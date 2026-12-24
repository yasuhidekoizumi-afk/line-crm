/**
 * FERMENT: メール配信実行エンジン
 *
 * キャンペーン・フローのメール配信を実行するコアロジック。
 * Resend API を呼び出し、結果を email_logs に記録する。
 *
 * 呼び出し元:
 *   - apps/worker/src/ferment/routes/campaigns.ts (即時配信・スケジュール)
 *   - apps/worker/src/ferment/cron-campaigns.ts (定期チェック)
 *   - apps/worker/src/ferment/cron-flows.ts (フロー配信)
 *
 * 依存:
 *   - packages/email-sdk (Resend クライアント)
 *   - apps/worker/src/ferment/personalize.ts
 *   - @line-crm/db
 */

import { sendEmail } from '@line-crm/email-sdk';
import {
  getEmailCampaignById,
  getEmailTemplateById,
  getSegmentMembersWithEmail,
  isSuppressed,
  createEmailLog,
  updateEmailLog,
  updateEmailCampaign,
  generateFermentId,
  type Customer,
  type EmailTemplate,
} from '@line-crm/db';
import { personalizeEmail } from './personalize.js';
import { hasVerifiedMarketingConsent } from '../services/marketing-consent.js';
import { areLineBroadcastsPaused } from '../services/delivery-safety.js';
import { notifySlack } from './slack-notifier.js';
import type { FermentBindings } from './types.js';

/** Worker の Env 型（index.ts で定義される完全な型を参照） */

/** メール1通を送信してログに記録する */
async function sendOneEmail(
  customer: Customer,
  template: EmailTemplate,
  campaignId: string | null,
  flowId: string | null,
  stepId: string | null,
  env: FermentBindings,
): Promise<{ ok: boolean; logId: string }> {
  if (!env.RESEND_API_KEY || !env.FERMENT_HMAC_SECRET || !env.FERMENT_UNSUBSCRIBE_BASE_URL) {
    throw new Error("Marketing email configuration incomplete");
  }
  if (!await hasVerifiedMarketingConsent(env.DB, customer) || await isSuppressed(env.DB, customer.email!)) {
    return { ok: false, logId: "" };
  }
  const logId = generateFermentId('log');

  // パーソナライズ
  const content = await personalizeEmail(template, customer, {
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
    FERMENT_UNSUBSCRIBE_BASE_URL: env.FERMENT_UNSUBSCRIBE_BASE_URL,
    FERMENT_HMAC_SECRET: env.FERMENT_HMAC_SECRET,
  });

  // 送信元情報（リージョン別）
  const fromName =
    customer.region === 'US'
      ? (env.FERMENT_FROM_NAME_US ?? 'ORYZAE')
      : (env.FERMENT_FROM_NAME_JP ?? 'オリゼ');
  const fromEmail =
    customer.region === 'US'
      ? (env.FERMENT_FROM_EMAIL_US ?? 'noreply@mail.oryzae.com')
      : (env.FERMENT_FROM_EMAIL_JP ?? 'noreply@mail.oryzae.jp');
  const from = template.from_email
    ? `${template.from_name} <${template.from_email}>`
    : `${fromName} <${fromEmail}>`;

  // List-Unsubscribe ヘッダー設定（CAN-SPAM / RFC 8058 対応）
  const unsubscribeUrl = content.html.match(/href="([^"]*unsubscribe[^"]*)"/)?.at(1);
  const headers: Record<string, string> = {};
  if (!unsubscribeUrl || !unsubscribeUrl.startsWith(env.FERMENT_UNSUBSCRIBE_BASE_URL)) {
    throw new Error('Verified unsubscribe URL required');
  }
  if (unsubscribeUrl) {
    headers['List-Unsubscribe'] = `<${unsubscribeUrl}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  // ログを queued で作成
  await createEmailLog(env.DB, {
    log_id: logId,
    customer_id: customer.customer_id,
    campaign_id: campaignId,
    flow_id: flowId,
    step_id: stepId,
    template_id: template.template_id,
    to_email: customer.email!,
    subject: content.subject,
    body_html: content.html,
    variant: content.variant ?? null,
    resend_id: null,
    status: 'queued',
    sent_at: null,
    delivered_at: null,
    opened_at: null,
    first_clicked_at: null,
    bounced_at: null,
    unsubscribed_at: null,
    converted_at: null,
    revenue: 0,
    error_message: null,
  });

  // パーソナライズ中の配信停止・同意撤回も送信直前に再確認する。
  if (!await hasVerifiedMarketingConsent(env.DB, customer) || await isSuppressed(env.DB, customer.email!)) {
    await updateEmailLog(env.DB, logId, { status: "failed", error_message: "Marketing consent not confirmed" });
    return { ok: false, logId };
  }
  // Resend API で送信
  const result = await sendEmail(env.RESEND_API_KEY ?? '', {
    from,
    to: customer.email!,
    subject: content.subject,
    html: content.html,
    text: content.text || undefined,
    replyTo: template.reply_to ?? undefined,
    headers,
    tags: [
      { name: 'campaign_id', value: campaignId ?? 'flow' },
      { name: 'template_id', value: template.template_id },
    ],
  });

  if (result.ok && result.resendId) {
    await updateEmailLog(env.DB, logId, {
      status: 'sent',
      resend_id: result.resendId,
      sent_at: new Date().toISOString(),
    });
  } else {
    await updateEmailLog(env.DB, logId, {
      status: 'failed',
      error_message: result.error ?? 'Unknown error',
    });
  }

  return { ok: result.ok, logId };
}

// ============================================================
// キャンペーン配信
// ============================================================

/**
 * キャンペーンのメールを一斉配信する
 *
 * 設計:
 * - 対象顧客を 500件ずつバッチ処理
 * - Resend のレート制限（2 req/s）に合わせて間隔調整
 * - Workers の CPU 制限を考慮し、1バッチ = 最大 100通 に制限
 *   （大規模配信は Cron で継続呼び出し）
 *
 * @param campaignId キャンペーン ID
 * @param env Worker 環境変数
 * @param batchOffset 再開時のオフセット
 */
export async function executeCampaign(
  campaignId: string,
  env: FermentBindings,
  batchOffset = 0,
): Promise<{ sent: number; failed: number; done: boolean }> {
  const campaign = await getEmailCampaignById(env.DB, campaignId);
  if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

  // LINE チャネル → broadcast.ts にディスパッチ
  if (campaign.channel === 'line') {
    try {
      const { LineClient } = await import('@line-crm/line-sdk');
      const { getLineAccountById } = await import('@line-crm/db');
      let accessToken: string;
      if (campaign.line_account_id) {
        const account = await getLineAccountById(env.DB, campaign.line_account_id);
        if (!account?.is_active || !account.channel_access_token) throw new Error("LINE account unavailable");
        accessToken = account.channel_access_token;
      } else {
        accessToken = env.LINE_CHANNEL_ACCESS_TOKEN;
      }
      const lineClient = new LineClient(accessToken);
      const { processBroadcastSend } = await import('../services/broadcast.js');
      await processBroadcastSend(
        env.DB,
        lineClient,
        campaignId,
        env.WORKER_URL,
      );
      return { sent: 0, failed: 0, done: true };
    } catch (err) {
      console.error('[FERMENT] LINE campaign failed:', err);
      await updateEmailCampaign(env.DB, campaignId, { status: 'failed' });
      return { sent: 0, failed: 0, done: true };
    }
  }

  if (!campaign.template_id) throw new Error(`Campaign has no template: ${campaignId}`);

  const template = await getEmailTemplateById(env.DB, campaign.template_id);
  if (!template) throw new Error(`Template not found: ${campaign.template_id}`);

  // 同じキャンペーンの同時実行や再送を止める。進捗の自動継続は別の永続キューで実装する。
  if (batchOffset !== 0) throw new Error('Campaign continuation is not enabled');
  const claim = await env.DB.prepare("UPDATE email_campaigns SET status = 'sending' WHERE campaign_id = ? AND status IN ('draft','scheduled')")
    .bind(campaignId).run();
  if ((claim.meta?.changes ?? 0) !== 1) throw new Error('Campaign is not available for sending');

  const BATCH_SIZE = 40; // 1回のバッチで処理する上限（Workersサブリクエスト制限対策）
  const customers = campaign.segment_id
    ? await getSegmentMembersWithEmail(env.DB, campaign.segment_id, BATCH_SIZE, batchOffset)
    : [];

  let sent = 0;
  let failed = 0;

  for (const customer of customers) {
    if (!customer.email) continue;

    // 配信停止リストチェック
    const suppressed = await isSuppressed(env.DB, customer.email);
    if (suppressed || !await hasVerifiedMarketingConsent(env.DB, customer)) continue;

    const { ok } = await sendOneEmail(customer, template, campaignId, null, null, env);
    if (ok) sent++;
    else failed++;

    // Resend レート制限対応: 1000ms 待機（1 req/s に調整）
    // Workers では setTimeout が使えないため fetch で代替
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  }

  const isLastBatch = customers.length < BATCH_SIZE;

  if (isLastBatch) {
    // 全送信完了
    const now = new Date().toISOString();
    await updateEmailCampaign(env.DB, campaignId, {
      status: 'sent',
      sent_at: now,
      total_sent: campaign.total_sent + sent,
    });

    // Slack 通知
    if (env.SLACK_WEBHOOK_URL) {
      await notifySlack({
        webhookUrl: env.SLACK_WEBHOOK_URL,
        channel: '#marketing',
        title: `📧 キャンペーン配信完了: ${campaign.name}`,
        fields: [
          { label: '送信数', value: String(campaign.total_sent + sent) },
          { label: '失敗数', value: String(failed) },
          { label: '完了時刻', value: now },
        ],
        color: failed > 0 ? 'warning' : 'good',
      });
    }
  }

  return { sent, failed, done: isLastBatch };
}

// ============================================================
// フロー配信（単一ステップ）
// ============================================================

/**
 * フローの1ステップを特定顧客に配信する
 * LINE チャネルとメールチャネルの両方をサポート
 *
 * 呼び出し元: cron-flows.ts の enrollment 処理
 */
export async function executeFlowStep(
  customer: Customer,
  templateId: string | null,
  flowId: string,
  stepId: string,
  env: FermentBindings,
  step?: { channel?: string; message_type?: string; message_content?: string; line_account_id?: string },
): Promise<{ ok: boolean }> {
  // LINE チャネル
  if (step?.channel === 'line') {
    if (!step.message_type || !step.message_content) return { ok: false };
    if (!customer.line_user_id) return { ok: false };
    if (await areLineBroadcastsPaused(env.DB)) return { ok: false };
    const recipient = await env.DB.prepare("SELECT 1 FROM friends WHERE line_user_id = ? AND line_account_id IS ? AND is_following = 1")
      .bind(customer.line_user_id, step.line_account_id ?? null).first();
    if (!recipient) return { ok: false };
    try {
      const { LineClient } = await import('@line-crm/line-sdk');
      const { getLineAccountById } = await import('@line-crm/db');
      let accessToken: string;
      if (step.line_account_id) {
        const account = await getLineAccountById(env.DB, step.line_account_id);
        accessToken = account?.channel_access_token ?? env.LINE_CHANNEL_ACCESS_TOKEN;
      } else {
        accessToken = env.LINE_CHANNEL_ACCESS_TOKEN;
      }
      const lineClient = new LineClient(accessToken);
      const { buildMessage } = await import('../services/step-delivery.js');
      await lineClient.pushMessage(customer.line_user_id, [buildMessage(step.message_type, step.message_content)]);
      return { ok: true };
    } catch (err) {
      console.error('[FERMENT] LINE flow step failed:', err);
      return { ok: false };
    }
  }

  // メールチャネル（従来の動作）
  if (!customer.email) return { ok: false };
  if (!templateId) return { ok: false };

  const suppressed = await isSuppressed(env.DB, customer.email);
  if (suppressed) return { ok: false };

  const template = await getEmailTemplateById(env.DB, templateId);
  if (!template) return { ok: false };

  const { ok } = await sendOneEmail(customer, template, null, flowId, stepId, env);
  return { ok };
}