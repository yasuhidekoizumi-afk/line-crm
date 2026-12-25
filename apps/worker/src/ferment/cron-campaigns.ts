/**
 * FERMENT: スケジュール済みキャンペーンの自動配信 cron
 *
 * 10分毎に実行 (wrangler.toml の cron: every 10 minutes)
 * scheduled_at <= now かつ status = 'scheduled' のキャンペーンを配信開始する。
 *
 * 呼び出し元:
 *   - apps/worker/src/index.ts (scheduled handler)
 */

import { getScheduledCampaignsDue, updateEmailCampaign } from '@line-crm/db';
import { executeCampaign } from './send-engine.js';
import { notifySlack } from './slack-notifier.js';
import type { FermentBindings } from './types.js';


/**
 * 送信時刻を過ぎたスケジュール済みキャンペーンを処理する
 */
export async function processScheduledEmailCampaigns(env: FermentBindings): Promise<void> {
  const dueCampaigns = await getScheduledCampaignsDue(env.DB);

  for (const campaign of dueCampaigns) {
    console.log(`[FERMENT] キャンペーン配信開始: ${campaign.campaign_id} (${campaign.name})`);

    try {
      // 対象顧客数を取得して total_targets を更新
      if (campaign.segment_id) {
        const countResult = await env.DB
          .prepare(`SELECT COUNT(*) AS total FROM segment_members WHERE segment_id = ?`)
          .bind(campaign.segment_id)
          .first<{ total: number }>();
        await updateEmailCampaign(env.DB, campaign.campaign_id, {
          total_targets: countResult?.total ?? 0,
        });
      }

      await executeCampaign(campaign.campaign_id, env);
    } catch (err) {
      console.error(`[FERMENT] キャンペーン配信エラー: ${campaign.campaign_id}`, err);
      // 送信権を取得済みの別ワーカーの状態や送信結果が不明な処理を上書きしない。
      await env.DB.prepare("UPDATE email_campaigns SET status = 'failed' WHERE campaign_id = ? AND status = 'scheduled'")
        .bind(campaign.campaign_id).run();

      if (env.SLACK_WEBHOOK_URL) {
        await notifySlack({
          webhookUrl: env.SLACK_WEBHOOK_URL,
          channel: '#marketing-alerts',
          title: `🚨 キャンペーン配信失敗: ${campaign.name}`,
          fields: [
            { label: 'Campaign ID', value: campaign.campaign_id },
            { label: 'エラー', value: String(err) },
          ],
          color: 'danger',
        });
      }
    }
  }
}
