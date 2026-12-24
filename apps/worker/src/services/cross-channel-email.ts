/**
 * LINE未到達者へのメール配信（クロスチャネルの最小実装）。
 *
 * 目的: LINEをブロックしている人（実ユーザー）のうち、メールで届く相手にだけ送る。
 * 同じ人にLINEとメールの両方を送らないための「振り分け」であり、重複排除そのもの。
 *
 * 安全側の約束:
 *   - 同意は Shopify の emailMarketingConsent が SUBSCRIBED のものだけ（email_contacts）
 *   - 配信停止（email_suppressions）に載っているアドレスには送らない
 *   - 直近 N 日に同じアドレスへ送っていれば除外する（連投を避ける）
 *   - dryRun が既定。実送信は dryRun:false を明示したときだけ
 *   - 1回の上限は500通。全件一括は作らない（事故ったとき戻せない）
 */

import { sendEmail } from '@line-crm/email-sdk';
import { isSuppressed } from '@line-crm/db';
import { hasVerifiedMarketingConsent } from './marketing-consent.js';
import { generateUnsubscribeUrl } from '../ferment/personalize.js';
import { splitHoldout, twoProportionZ } from '../utils/broadcast-holdout.js';

const DEFAULT_SUPPRESSION_WINDOW_DAYS = 7;


export interface EmailHoldoutReport {
  sendId: string;
  windowDays: number;
  sendCount: number;
  holdoutCount: number;
  sendBuyers: number;
  holdoutBuyers: number;
  sendRevenue: number;
  holdoutRevenue: number;
  sendPurchaseRatePct: number | null;
  holdoutPurchaseRatePct: number | null;
  liftPctPoints: number | null;
  incrementalOrders: number | null;
  incrementalRevenue: number | null;
  minDetectableLiftPctPoints: number | null;
  verdict: 'ok' | 'no-uplift' | 'insufficient' | 'no-holdout';
}

const PAID = "('paid','partially_paid','partially_refunded')";

/**
 * メール送信1回ぶんの増分。送った群と外した群の購入率を、同じ日数で比べる。
 * 率の分母は記録した割付（email_send_recipients）の実数。
 */
export async function getEmailHoldoutReport(
  db: D1Database,
  sendId: string,
  windowDays = 7,
): Promise<EmailHoldoutReport> {
  const days = Math.min(30, Math.max(1, Math.round(windowDays)));

  const rows = await db
    .prepare(
      `SELECT r.grp AS grp,
              COUNT(*) AS n,
              COUNT(DISTINCT o.friend_id) AS buyers,
              COALESCE(SUM(o.total_price), 0) AS revenue
       FROM email_send_recipients r
       LEFT JOIN shopify_orders o
         ON o.friend_id = r.friend_id
        AND o.cancelled_at IS NULL
        AND o.financial_status IN ${PAID}
        AND datetime(o.created_at_shopify) >= datetime(r.created_at)
        AND datetime(o.created_at_shopify) < datetime(r.created_at, '+${days} days')
       WHERE r.send_id = ?
       GROUP BY r.grp`,
    )
    .bind(sendId)
    .all<{ grp: string; n: number; buyers: number; revenue: number }>();

  const send = (rows.results ?? []).find((r) => r.grp === 'send');
  const holdout = (rows.results ?? []).find((r) => r.grp === 'holdout');
  const sendCount = send?.n ?? 0;
  const holdoutCount = holdout?.n ?? 0;
  const sendBuyers = send?.buyers ?? 0;
  const holdoutBuyers = holdout?.buyers ?? 0;
  const sendRevenue = send?.revenue ?? 0;
  const holdoutRevenue = holdout?.revenue ?? 0;

  const sendRate = sendCount > 0 ? sendBuyers / sendCount : null;
  const holdoutRate = holdoutCount > 0 ? holdoutBuyers / holdoutCount : null;
  let liftPctPoints: number | null = null;
  let incrementalOrders: number | null = null;
  let incrementalRevenue: number | null = null;
  const buyers = sendBuyers + holdoutBuyers;
  const revenue = sendRevenue + holdoutRevenue;
  const aov = buyers > 0 ? revenue / buyers : null;

  if (sendRate !== null && holdoutRate !== null) {
    liftPctPoints = Math.round((sendRate - holdoutRate) * 10000) / 100;
    incrementalOrders = Math.round(sendBuyers - sendCount * holdoutRate);
    if (aov !== null) incrementalRevenue = Math.round(incrementalOrders * aov);
  }

  let minDetectableLiftPctPoints: number | null = null;
  if (sendCount > 0 && holdoutCount > 0 && buyers > 0) {
    const pooled = buyers / (sendCount + holdoutCount);
    const arm = Math.min(sendCount, holdoutCount);
    minDetectableLiftPctPoints =
      Math.round(2.802 * Math.sqrt((2 * pooled * (1 - pooled)) / arm) * 10000) / 100;
  }

  let verdict: EmailHoldoutReport['verdict'] = 'ok';
  if (holdoutCount === 0) verdict = 'no-holdout';
  else if (holdoutCount < 100 || sendCount === 0) verdict = 'insufficient';
  else if ((liftPctPoints ?? 0) <= 0) verdict = 'no-uplift';

  return {
    sendId,
    windowDays: days,
    sendCount,
    holdoutCount,
    sendBuyers,
    holdoutBuyers,
    sendRevenue: Math.round(sendRevenue),
    holdoutRevenue: Math.round(holdoutRevenue),
    sendPurchaseRatePct: sendRate === null ? null : Math.round(sendRate * 10000) / 100,
    holdoutPurchaseRatePct: holdoutRate === null ? null : Math.round(holdoutRate * 10000) / 100,
    liftPctPoints,
    incrementalOrders,
    incrementalRevenue,
    minDetectableLiftPctPoints,
    verdict,
  };
}

export interface CrossChannelRecipient {
  friendId: string;
  email: string;
  customerId: string | null;
  displayName: string | null;
}

export interface CrossChannelAudience {
  total: number;
  recipients: CrossChannelRecipient[];
  suppressionWindowDays: number;
}

export async function getCrossChannelAudience(
  db: D1Database,
  options: { limit?: number; dedupeDays?: number } = {},
): Promise<CrossChannelAudience> {
  const limit = Math.min(500, Math.max(1, options.limit ?? 50));
  const dedupeDays = Math.max(0, options.dedupeDays ?? DEFAULT_SUPPRESSION_WINDOW_DAYS);

  const rows = await db
    .prepare(
      `SELECT f.id AS friend_id, e.email AS email, c.customer_id AS customer_id, c.display_name AS display_name
       FROM friends f
       JOIN customers c ON c.line_user_id = f.line_user_id
       JOIN email_contacts e ON e.shopify_customer_id = c.shopify_customer_id_jp
       WHERE f.line_user_id LIKE 'U%'
         AND f.is_following = 0
         AND e.email_state = 'SUBSCRIBED'
         AND e.email IS NOT NULL AND e.email <> ''
         AND NOT EXISTS (SELECT 1 FROM email_suppressions s WHERE s.email = e.email)
         AND NOT EXISTS (
           SELECT 1 FROM email_logs l
           WHERE l.to_email = e.email
             AND l.queued_at >= datetime('now', '+9 hours', '-${dedupeDays} days')
         )
       ORDER BY e.email
       LIMIT ?`,
    )
    .bind(limit)
    .all<{ friend_id: string; email: string; customer_id: string | null; display_name: string | null }>();

  const countRow = await db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM friends f
       JOIN customers c ON c.line_user_id = f.line_user_id
       JOIN email_contacts e ON e.shopify_customer_id = c.shopify_customer_id_jp
       WHERE f.line_user_id LIKE 'U%'
         AND f.is_following = 0
         AND e.email_state = 'SUBSCRIBED'
         AND e.email IS NOT NULL AND e.email <> ''
         AND NOT EXISTS (SELECT 1 FROM email_suppressions s WHERE s.email = e.email)`,
    )
    .first<{ n: number }>();

  return {
    total: countRow?.n ?? 0,
    recipients: (rows.results ?? []).map((r) => ({
      friendId: r.friend_id,
      email: r.email,
      customerId: r.customer_id,
      displayName: r.display_name,
    })),
    suppressionWindowDays: dedupeDays,
  };
}

export interface CrossChannelSendResult {
  dryRun: boolean;
  /** この送信の識別子。対照群の集計はこのIDで引く */
  sendId: string | null;
  targeted: number;
  holdoutCount: number;
  sent: number;
  failed: number;
  errors: string[];
}

/**
 * 実送信。dryRun のときは送らずに対象だけ返す。
 * 本文に配信停止リンクが無い場合は送らない（解除できない配信を作らない）。
 */
export async function sendCrossChannelEmail(
  db: D1Database,
  env: {
    RESEND_API_KEY?: string;
    FERMENT_FROM_EMAIL_JP?: string;
    FERMENT_FROM_NAME_JP?: string;
    FERMENT_UNSUBSCRIBE_BASE_URL?: string;
    FERMENT_HMAC_SECRET?: string;
  },
  options: {
    subject: string;
    html: string;
    dryRun?: boolean;
    limit?: number;
    dedupeDays?: number;
    /** 対照群として送らない割合（%）。既定10%。母数200人未満では抽選しない */
    holdoutPct?: number;
  },
): Promise<CrossChannelSendResult> {
  const dryRun = options.dryRun !== false;
  const audience = await getCrossChannelAudience(db, {
    limit: options.limit,
    dedupeDays: options.dedupeDays,
  });

  const result: CrossChannelSendResult = {
    dryRun,
    sendId: null,
    targeted: audience.recipients.length,
    holdoutCount: 0,
    sent: 0,
    failed: 0,
    errors: [],
  };

  if (dryRun || audience.recipients.length === 0) return result;

  if (!env.RESEND_API_KEY) {
    // 未設定を「送信スキップ（成功）」にしない。
    throw new Error('RESEND_API_KEY が未設定です');
  }
  // 配信停止は宛先ごとに署名付きURLが要る。プレースホルダーを必須にし、
  // 無い本文は送らない（解除できない配信を作らない）。
  const hasPlaceholder = options.html.includes('{{unsubscribe_url}}');
  if (!hasPlaceholder || !env.FERMENT_HMAC_SECRET) {
    throw new Error('本文に {{unsubscribe_url}} を含めてください（宛先ごとの配信停止リンク）');
  }

  const fromEmail = env.FERMENT_FROM_EMAIL_JP ?? 'hello@mail.oryzae.site';
  const fromName = env.FERMENT_FROM_NAME_JP ?? 'ORYZAE';
  const from = `${fromName} <${fromEmail}>`;

  // 対照群: 送らなかった群と送った群の両方を残し、あとで購入率を比べられるようにする。
  const sendId = `eml_${crypto.randomUUID()}`;
  const split = splitHoldout(audience.recipients, {
    broadcastId: sendId,
    pct: options.holdoutPct ?? 10,
    key: (r) => r.friendId,
  });
  result.sendId = sendId;
  result.holdoutCount = split.held.length;

  try {
    const assignmentRows = [...split.send.map((r) => ({ r, grp: 'send' as const })), ...split.held.map((r) => ({ r, grp: 'holdout' as const }))];
    if (assignmentRows.length > 0) {
      await db.batch(
        assignmentRows.map(({ r, grp }) =>
          db
            .prepare(
              `INSERT OR IGNORE INTO email_send_recipients (send_id, friend_id, email, grp, bucket)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .bind(sendId, r.friendId, r.email, grp, split.bucketByKey.get(r.friendId) ?? -1),
        ),
      );
    }
  } catch (error) {
    // 割付が残らないと増分を説明できないので、送らずに止める
    throw new Error(`対照群の記録に失敗したため送信を中止しました: ${error instanceof Error ? error.message : String(error)}`);
  }

  for (const recipient of split.send) {
    try {
      const customer = await db.prepare('SELECT shopify_customer_id_jp, region FROM customers WHERE customer_id = ?')
        .bind(recipient.customerId).first<{ shopify_customer_id_jp: string | null; region: string }>();
      if (!customer || !await hasVerifiedMarketingConsent(db, { ...customer, email: recipient.email }) || await isSuppressed(db, recipient.email)) {
        result.failed += 1;
        continue;
      }
      const html = hasPlaceholder
        ? options.html.replaceAll(
            '{{unsubscribe_url}}',
            await generateUnsubscribeUrl(
              env.FERMENT_UNSUBSCRIBE_BASE_URL ?? 'https://oryzae-line-crm.oryzae.workers.dev/email/unsubscribe',
              recipient.email,
              env.FERMENT_HMAC_SECRET!,
            ),
          )
        : options.html;

      const res = await sendEmail(env.RESEND_API_KEY, {
        from,
        to: recipient.email,
        subject: options.subject,
        html,
      });
      if (!res.ok || !res.resendId) throw new Error(res.error ?? 'Resend did not accept the message');
      const resendId = res.resendId;
      await db
        .prepare(
          `INSERT INTO email_logs (log_id, customer_id, campaign_id, to_email, subject, body_html, resend_id, status, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))`,
        )
        .bind(
          `log_${crypto.randomUUID()}`,
          recipient.customerId,
          sendId,
          recipient.email,
          options.subject,
          html,
          resendId,
        )
        .run();
      result.sent += 1;
    } catch (error) {
      result.failed += 1;
      if (result.errors.length < 5) {
        result.errors.push(`${recipient.email}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return result;
}
