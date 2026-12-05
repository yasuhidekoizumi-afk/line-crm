/**
 * 配信の非配信対照群（holdout）の記録と、増分の集計。
 *
 * 何を出すか:
 *   配信した群の購入率と、意図的に外した群の購入率。差が「配信したから増えた分」。
 *   売上は出すが、貢献利益は出さない（shopify_products に原価が未投入のため）。
 *
 * 何を出さないか:
 *   「配信経由の売上」だけを単独で出さない。それは元から買う人を含むため、増分ではない。
 *   クリック帰属（下限）と対照群比較（増分）は別の数字として扱う。
 */

import { normalizeHoldoutPct, twoProportionZ } from '../utils/broadcast-holdout.js';

/** 1回の batch に載せる行数。D1のバインド上限（実測 約100）に合わせる */
const HOLDOUT_INSERT_CHUNK = 100;

const PAID_STATUSES = "('paid', 'partially_paid', 'partially_refunded')";

export interface HoldoutRecipient {
  friendId: string;
  lineUserId: string;
  bucket: number;
}

export interface HoldoutInsertResult {
  inserted: number;
  failed: number;
  firstError: string | null;
}

/**
 * 外した人を記録する。送信の前に呼ぶ（送信中に落ちても「誰を外したか」が残るように）。
 * 失敗しても throw しない: 記録できないことで配信自体を止めない。ただし件数と理由は返す。
 */
export async function recordBroadcastHoldouts(
  db: D1Database,
  broadcastId: string,
  rows: HoldoutRecipient[],
): Promise<HoldoutInsertResult> {
  const result: HoldoutInsertResult = { inserted: 0, failed: 0, firstError: null };
  if (rows.length === 0) return result;

  const sql = `INSERT OR IGNORE INTO broadcast_holdouts (broadcast_id, friend_id, line_user_id, bucket)
    VALUES (?, ?, ?, ?)`;

  for (let i = 0; i < rows.length; i += HOLDOUT_INSERT_CHUNK) {
    const chunk = rows.slice(i, i + HOLDOUT_INSERT_CHUNK);
    try {
      const statements = chunk.map((row) =>
        db.prepare(sql).bind(broadcastId, row.friendId, row.lineUserId, row.bucket),
      );
      const results = await db.batch(statements);
      for (const r of results as Array<{ meta?: { changes?: number } }>) {
        result.inserted += r?.meta?.changes ?? 0;
      }
    } catch (error) {
      result.failed += chunk.length;
      result.firstError ??= error instanceof Error ? error.message : String(error);
    }
  }

  return result;
}

export type HoldoutVerdict = 'ok' | 'no-uplift' | 'insufficient' | 'no-holdout';

export interface BroadcastHoldoutReport {
  broadcastId: string;
  sentAt: string;
  windowDays: number;
  holdoutPct: number;
  /** 配信した人数（messages_log の実数） */
  sendCount: number;
  /** 外した人数 */
  holdoutCount: number;
  /** 配信対象だったはずの人数（broadcasts.total_count − holdout_count）。控えの欠落検知用 */
  expectedSendCount: number;
  sendBuyers: number;
  holdoutBuyers: number;
  sendRevenue: number;
  holdoutRevenue: number;
  sendPurchaseRatePct: number | null;
  holdoutPurchaseRatePct: number | null;
  /** 購入率の差（ポイント）。これが増分の本体 */
  liftPctPoints: number | null;
  /** 増分注文数（配信群の実績 − 対照群の率で期待される数） */
  incrementalOrders: number | null;
  /** 増分売上（円）。貢献利益ではない */
  incrementalRevenue: number | null;
  aov: number | null;
  z: number | null;
  pValue: number | null;
  /** この母数で検出できる最小の改善幅（ポイント、両側5%・検出力80%） */
  minDetectableLiftPctPoints: number | null;
  verdict: HoldoutVerdict;
  notes: string[];
}

export interface HoldoutReportInput {
  broadcastId: string;
  sentAt: string;
  totalCount: number;
  holdoutCount: number;
  holdoutPct: number;
  windowDays?: number;
}

/**
 * 配信1本の増分を集計する。
 * 率の分母は messages_log の実数（実際に送った相手）に揃える。
 */
export async function getBroadcastHoldoutReport(
  db: D1Database,
  input: HoldoutReportInput,
): Promise<BroadcastHoldoutReport> {
  const windowDays = Math.min(30, Math.max(1, Math.round(input.windowDays ?? 7)));
  const notes: string[] = [];
  const orderFilter = `o.cancelled_at IS NULL
       AND o.financial_status IN ${PAID_STATUSES}
       AND datetime(o.created_at_shopify) >= datetime(?)
       AND datetime(o.created_at_shopify) < datetime(?, '+${windowDays} days')`;

  const counts = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM broadcast_holdouts WHERE broadcast_id = ?) AS holdout_count,
         (SELECT COUNT(DISTINCT friend_id) FROM messages_log WHERE broadcast_id = ?) AS send_count`,
    )
    .bind(input.broadcastId, input.broadcastId)
    .first<{ holdout_count: number; send_count: number }>();

  const holdoutStats = await db
    .prepare(
      `SELECT COUNT(DISTINCT o.friend_id) AS buyers, COALESCE(SUM(o.total_price), 0) AS revenue
       FROM broadcast_holdouts h
       JOIN shopify_orders o ON o.friend_id = h.friend_id
       WHERE h.broadcast_id = ?
         AND ${orderFilter}`,
    )
    .bind(input.broadcastId, input.sentAt, input.sentAt)
    .first<{ buyers: number; revenue: number }>();

  const sendStats = await db
    .prepare(
      `SELECT COUNT(DISTINCT o.friend_id) AS buyers, COALESCE(SUM(o.total_price), 0) AS revenue
       FROM (SELECT DISTINCT friend_id FROM messages_log WHERE broadcast_id = ? AND friend_id IS NOT NULL) m
       JOIN shopify_orders o ON o.friend_id = m.friend_id
       WHERE ${orderFilter}`,
    )
    .bind(input.broadcastId, input.sentAt, input.sentAt)
    .first<{ buyers: number; revenue: number }>();

  const sendCount = counts?.send_count ?? 0;
  const holdoutCount = counts?.holdout_count ?? 0;
  const sendBuyers = sendStats?.buyers ?? 0;
  const holdoutBuyers = holdoutStats?.buyers ?? 0;
  const sendRevenue = sendStats?.revenue ?? 0;
  const holdoutRevenue = holdoutStats?.revenue ?? 0;
  // total_count は「実際に送る対象」から対照群を除いた数で保存している（画面の成功/対象を崩さないため）
  const expectedSendCount = Math.max(0, input.totalCount ?? 0);

  const sendRate = sendCount > 0 ? sendBuyers / sendCount : null;
  const holdoutRate = holdoutCount > 0 ? holdoutBuyers / holdoutCount : null;

  let liftPctPoints: number | null = null;
  let incrementalOrders: number | null = null;
  let incrementalRevenue: number | null = null;
  const buyers = sendBuyers + holdoutBuyers;
  const revenue = sendRevenue + holdoutRevenue;
  const aov = buyers > 0 ? revenue / buyers : null;

  if (sendRate !== null && holdoutRate !== null) {
    liftPctPoints = round2((sendRate - holdoutRate) * 100);
    incrementalOrders = Math.round(sendBuyers - sendCount * holdoutRate);
    if (aov !== null) incrementalRevenue = Math.round(incrementalOrders * aov);
  }

  const { z, pValue } = twoProportionZ(sendBuyers, sendCount, holdoutBuyers, holdoutCount);

  // この母数で見える最小の差。これより小さい改善は「無かった」と区別できない。
  let minDetectableLiftPctPoints: number | null = null;
  if (sendCount > 0 && holdoutCount > 0 && buyers > 0) {
    const pooled = buyers / (sendCount + holdoutCount);
    const arm = Math.min(sendCount, holdoutCount);
    minDetectableLiftPctPoints = round2(
      2.802 * Math.sqrt((2 * pooled * (1 - pooled)) / arm) * 100,
    );
  }

  let verdict: HoldoutVerdict = 'ok';
  if (holdoutCount === 0) {
    verdict = 'no-holdout';
    notes.push('対照群が無い。この配信の増分は測れない（帰属の数字は下限であり増分ではない）');
  } else if (holdoutCount < 100 || sendCount === 0) {
    verdict = 'insufficient';
    notes.push('対照群または配信群が小さすぎる。外し率を上げるか、複数配信で合算して判断する');
  } else if ((liftPctPoints ?? 0) <= 0) {
    verdict = 'no-uplift';
  }

  if (expectedSendCount > 0 && sendCount > 0 && sendCount < expectedSendCount * 0.95) {
    notes.push(
      `送信控え(messages_log)が対象${expectedSendCount}人に対し${sendCount}人分しか無い。分母が小さいぶん差は小さく出る（過小評価）`,
    );
  }
  if (minDetectableLiftPctPoints !== null && minDetectableLiftPctPoints > 3) {
    notes.push(
      `この母数で検出できるのは${minDetectableLiftPctPoints}pt以上の差のみ。それ未満は「効果なし」ではなく「判定不能」`,
    );
  }
  notes.push('貢献利益は出していない（原価・送料がD1に未連携）。ここに出るのは増分売上まで');

  return {
    broadcastId: input.broadcastId,
    sentAt: input.sentAt,
    windowDays,
    holdoutPct: normalizeHoldoutPct(input.holdoutPct),
    sendCount,
    holdoutCount,
    expectedSendCount,
    sendBuyers,
    holdoutBuyers,
    sendRevenue: Math.round(sendRevenue),
    holdoutRevenue: Math.round(holdoutRevenue),
    sendPurchaseRatePct: sendRate === null ? null : round2(sendRate * 100),
    holdoutPurchaseRatePct: holdoutRate === null ? null : round2(holdoutRate * 100),
    liftPctPoints,
    incrementalOrders,
    incrementalRevenue,
    aov: aov === null ? null : Math.round(aov),
    z,
    pValue,
    minDetectableLiftPctPoints,
    verdict,
    notes,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
