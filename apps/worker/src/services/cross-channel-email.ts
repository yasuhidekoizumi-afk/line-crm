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
import { generateUnsubscribeUrl } from '../ferment/personalize.js';

const DEFAULT_SUPPRESSION_WINDOW_DAYS = 7;

export interface CrossChannelRecipient {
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
      `SELECT e.email AS email, c.customer_id AS customer_id, c.display_name AS display_name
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
    .all<{ email: string; customer_id: string | null; display_name: string | null }>();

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
      email: r.email,
      customerId: r.customer_id,
      displayName: r.display_name,
    })),
    suppressionWindowDays: dedupeDays,
  };
}

export interface CrossChannelSendResult {
  dryRun: boolean;
  targeted: number;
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
  options: { subject: string; html: string; dryRun?: boolean; limit?: number; dedupeDays?: number },
): Promise<CrossChannelSendResult> {
  const dryRun = options.dryRun !== false;
  const audience = await getCrossChannelAudience(db, {
    limit: options.limit,
    dedupeDays: options.dedupeDays,
  });

  const result: CrossChannelSendResult = {
    dryRun,
    targeted: audience.recipients.length,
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
  if (!hasPlaceholder && !/unsubscribe/i.test(options.html)) {
    throw new Error('本文に {{unsubscribe_url}} を含めてください（宛先ごとの配信停止リンク）');
  }

  const fromEmail = env.FERMENT_FROM_EMAIL_JP ?? 'hello@mail.oryzae.site';
  const fromName = env.FERMENT_FROM_NAME_JP ?? 'ORYZAE';
  const from = `${fromName} <${fromEmail}>`;

  for (const recipient of audience.recipients) {
    try {
      const html = hasPlaceholder
        ? options.html.replaceAll(
            '{{unsubscribe_url}}',
            await generateUnsubscribeUrl(
              env.FERMENT_UNSUBSCRIBE_BASE_URL ?? 'https://oryzae-line-crm.oryzae.workers.dev/email/unsubscribe',
              recipient.email,
              env.FERMENT_HMAC_SECRET ?? 'dev-secret',
            ),
          )
        : options.html;

      const res = await sendEmail(env.RESEND_API_KEY, {
        from,
        to: recipient.email,
        subject: options.subject,
        html,
      });
      const resendId = (res as { id?: string }).id ?? null;
      await db
        .prepare(
          `INSERT INTO email_logs (log_id, customer_id, to_email, subject, body_html, resend_id, status, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, 'sent', strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))`,
        )
        .bind(
          `log_${crypto.randomUUID()}`,
          recipient.customerId,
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
