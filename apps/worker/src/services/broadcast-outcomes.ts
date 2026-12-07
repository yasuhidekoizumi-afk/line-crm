/**
 * 配信成果のスナップショットと、期間横断の集計。
 *
 * 設計:
 *   配信から7日経った時点で1回だけ計算し、broadcast_outcomes に1行で固定する。
 *   以後の集計はこの小さな表を SUM するだけ（messages_log を跨がない）。
 *   測定窓を後から動かさないため、7日を過ぎた注文は反映しない。
 */

const PAID = "('paid','partially_paid','partially_refunded')";

export interface OutcomeComputeResult {
  computed: number;
  skipped: number;
  errors: string[];
}

/**
 * 測定窓が終わっていて、まだ成果を計算していない配信を拾って計算する。
 * 1回の実行で最大 limit 件（cronで毎日少しずつ進める）。
 */
export async function computePendingBroadcastOutcomes(
  db: D1Database,
  options: { limit?: number; windowDays?: number; minAgeDays?: number; maxAgeDays?: number } = {},
): Promise<OutcomeComputeResult> {
  const limit = Math.min(50, Math.max(1, options.limit ?? 10));
  const windowDays = options.windowDays ?? 7;
  const minAge = options.minAgeDays ?? windowDays;
  const maxAge = options.maxAgeDays ?? 60;

  const pending = await db
    .prepare(
      `SELECT b.id, b.sent_at, b.total_count
       FROM broadcasts b
       LEFT JOIN broadcast_outcomes o ON o.broadcast_id = b.id
       WHERE b.status = 'sent'
         AND b.sent_at IS NOT NULL
         AND o.broadcast_id IS NULL
         AND datetime(b.sent_at) <= datetime('now', '+9 hours', '-${minAge} days')
         AND datetime(b.sent_at) >= datetime('now', '+9 hours', '-${maxAge} days')
       ORDER BY b.sent_at ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: string; sent_at: string; total_count: number }>();

  const result: OutcomeComputeResult = { computed: 0, skipped: 0, errors: [] };

  for (const b of pending.results ?? []) {
    try {
      await computeOne(db, b.id, b.sent_at, b.total_count ?? 0, windowDays);
      result.computed += 1;
    } catch (error) {
      result.errors.push(`${b.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return result;
}

async function computeOne(
  db: D1Database,
  broadcastId: string,
  sentAt: string,
  recipients: number,
  windowDays: number,
): Promise<void> {
  const clicks = await db
    .prepare(
      `SELECT COUNT(DISTINCT lc.friend_id) AS clickers
       FROM link_clicks lc
       JOIN tracked_links tl ON tl.id = lc.tracked_link_id
       WHERE tl.broadcast_id = ? AND lc.friend_id IS NOT NULL`,
    )
    .bind(broadcastId)
    .first<{ clickers: number }>();

  const purchases = await db
    .prepare(
      `SELECT COUNT(DISTINCT o.friend_id) AS buyers, COALESCE(SUM(o.total_price), 0) AS revenue
       FROM (SELECT DISTINCT friend_id FROM messages_log WHERE broadcast_id = ? AND friend_id IS NOT NULL) m
       JOIN shopify_orders o ON o.friend_id = m.friend_id
       WHERE o.cancelled_at IS NULL
         AND o.financial_status IN ${PAID}
         AND datetime(o.created_at_shopify) >= datetime(?)
         AND datetime(o.created_at_shopify) < datetime(?, '+${windowDays} days')`,
    )
    .bind(broadcastId, sentAt, sentAt)
    .first<{ buyers: number; revenue: number }>();

  const holdout = await db
    .prepare(
      `SELECT COUNT(DISTINCT h.friend_id) AS holdout_buyers
       FROM broadcast_holdouts h
       JOIN shopify_orders o ON o.friend_id = h.friend_id
       WHERE h.broadcast_id = ?
         AND o.cancelled_at IS NULL
         AND o.financial_status IN ${PAID}
         AND datetime(o.created_at_shopify) >= datetime(?)
         AND datetime(o.created_at_shopify) < datetime(?, '+${windowDays} days')`,
    )
    .bind(broadcastId, sentAt, sentAt)
    .first<{ holdout_buyers: number }>();

  const holdoutSend = await db
    .prepare('SELECT COUNT(*) AS n FROM broadcast_holdouts WHERE broadcast_id = ?')
    .bind(broadcastId)
    .first<{ n: number }>();

  const buyers = purchases?.buyers ?? 0;
  const revenue = purchases?.revenue ?? 0;
  const holdoutBuyers = holdout?.holdout_buyers ?? 0;
  const heldCount = holdoutSend?.n ?? 0;

  // 増分 = 実際の購入者 − (配信人数 × 対照群の購入率)
  let incrementalRevenue = 0;
  if (heldCount > 0 && recipients > 0) {
    const holdoutRate = holdoutBuyers / heldCount;
    const aov = buyers > 0 ? revenue / buyers : 0;
    const incrementalOrders = buyers - recipients * holdoutRate;
    incrementalRevenue = Math.round(incrementalOrders * aov);
  }

  await db
    .prepare(
      `INSERT INTO broadcast_outcomes
         (broadcast_id, sent_at, recipients, clickers, buyers, revenue,
          holdout_send, holdout_buyers, incremental_revenue, window_days, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))
       ON CONFLICT(broadcast_id) DO NOTHING`,
    )
    .bind(
      broadcastId,
      sentAt,
      recipients,
      clicks?.clickers ?? 0,
      buyers,
      Math.round(revenue),
      heldCount,
      holdoutBuyers,
      incrementalRevenue,
      windowDays,
    )
    .run();
}

export interface EfficiencySummary {
  days: number;
  broadcasts: number;
  recipients: number;
  clickers: number;
  buyers: number;
  revenue: number;
  incrementalRevenue: number;
  /** 対照群つきで測定できた配信の本数 */
  measuredBroadcasts: number;
  /** 配信1,000人あたりの売上（実績） */
  revenuePer1000: number;
  /** 配信1,000人あたりの増分売上（対照群がある配信のみ） */
  incrementalPer1000: number;
  /** 未計算の配信（cronが拾う前のもの） */
  pendingOutcomes: number;
}

/** 期間横断の集計。broadcast_outcomes のみを読む（軽い）。 */
export async function getEfficiencySummary(db: D1Database, days = 30): Promise<EfficiencySummary> {
  const windowDays = Math.min(180, Math.max(1, Math.round(days)));

  const row = await db
    .prepare(
      `SELECT COUNT(*) AS broadcasts,
              COALESCE(SUM(recipients), 0) AS recipients,
              COALESCE(SUM(clickers), 0) AS clickers,
              COALESCE(SUM(buyers), 0) AS buyers,
              COALESCE(SUM(revenue), 0) AS revenue,
              COALESCE(SUM(incremental_revenue), 0) AS incremental_revenue,
              COALESCE(SUM(CASE WHEN holdout_send > 0 THEN 1 ELSE 0 END), 0) AS measured
       FROM broadcast_outcomes
       WHERE datetime(sent_at) >= datetime('now', '+9 hours', '-${windowDays} days')`,
    )
    .first<Record<string, number>>();

  const pending = await db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM broadcasts b
       LEFT JOIN broadcast_outcomes o ON o.broadcast_id = b.id
       WHERE b.status = 'sent' AND b.sent_at IS NOT NULL AND o.broadcast_id IS NULL
         AND datetime(b.sent_at) >= datetime('now', '+9 hours', '-${windowDays} days')`,
    )
    .first<{ n: number }>();

  const recipients = row?.recipients ?? 0;
  return {
    days: windowDays,
    broadcasts: row?.broadcasts ?? 0,
    recipients,
    clickers: row?.clickers ?? 0,
    buyers: row?.buyers ?? 0,
    revenue: row?.revenue ?? 0,
    incrementalRevenue: row?.incremental_revenue ?? 0,
    measuredBroadcasts: row?.measured ?? 0,
    revenuePer1000: recipients > 0 ? Math.round(((row?.revenue ?? 0) / recipients) * 1000) : 0,
    incrementalPer1000: recipients > 0 ? Math.round(((row?.incremental_revenue ?? 0) / recipients) * 1000) : 0,
    pendingOutcomes: pending?.n ?? 0,
  };
}
