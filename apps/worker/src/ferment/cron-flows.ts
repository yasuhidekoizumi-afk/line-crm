/**
 * FERMENT: フロー（ステップ配信）の定期処理 cron
 *
 * 10分毎に実行 (wrangler.toml の cron: every 10 minutes)
 * next_send_at <= now かつ status = 'active' の enrollment を処理する。
 *
 * 呼び出し元:
 *   - apps/worker/src/index.ts (scheduled handler)
 */

import {
  getDueEnrollments,
  claimEnrollmentForDelivery,
  updateEnrollment,
  getEmailFlowSteps,
  getEmailFlowById,
  getCustomerById,
  generateFermentId,
} from '@line-crm/db';
import { executeFlowStep } from './send-engine.js';
import { areLineBroadcastsPaused } from '../services/delivery-safety.js';
import type { FermentBindings } from './types.js';


/**
 * 期限が来たフロー enrollment を処理する
 * 配送時間枠: 9:00〜23:00 JST（LINE側と統一）
 */
export async function processFlowDeliveries(env: FermentBindings): Promise<void> {
  // JST配送時間枠チェック
  const jstHour = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour: 'numeric', hour12: false });
  const hour = parseInt(jstHour, 10);
  if (hour < 9 || hour >= 23) {
    return; // 配送時間外
  }

  const enrollments = await getDueEnrollments(env.DB, 50);

  for (const enrollment of enrollments) {
    try {
      const flow = await getEmailFlowById(env.DB, enrollment.flow_id);
      if (!flow?.is_active) continue;
      const steps = await getEmailFlowSteps(env.DB, enrollment.flow_id);
      const currentStep = steps.find(s => s.step_order === enrollment.current_step);
      if (currentStep?.channel === 'line' && await areLineBroadcastsPaused(env.DB)) continue;
      if (!enrollment.next_send_at || !await claimEnrollmentForDelivery(env.DB, enrollment.enrollment_id, enrollment.next_send_at)) continue;

      if (!currentStep) {
        // ステップが見つからない = フロー完了
        await updateEnrollment(env.DB, enrollment.enrollment_id, {
          status: 'completed',
          completed_at: new Date().toISOString(),
        });
        continue;
      }

      // 顧客情報を取得
      const customer = await getCustomerById(env.DB, enrollment.customer_id);
      if (!customer) {
        await updateEnrollment(env.DB, enrollment.enrollment_id, { status: 'canceled' });
        continue;
      }

      // LINEチャネル: line_user_id 確認
      if (currentStep.channel === 'line' && !customer.line_user_id) {
        await updateEnrollment(env.DB, enrollment.enrollment_id, { status: 'canceled' });
        continue;
      }
      // メールチャネル: email + subscribe 確認
      if (currentStep.channel !== 'line' && !customer.email) {
        await updateEnrollment(env.DB, enrollment.enrollment_id, { status: 'canceled' });
        continue;
      }

      // このステップを配信
      const hasContent = currentStep.channel === 'line'
        ? currentStep.message_type && currentStep.message_content
        : currentStep.template_id;
      if (hasContent) {
        const delivered = await executeFlowStep(
          customer,
          currentStep.template_id ?? null,
          enrollment.flow_id,
          currentStep.step_id,
          env,
          { ...currentStep, message_type: currentStep.message_type ?? undefined,
            message_content: currentStep.message_content ?? undefined, line_account_id: flow.line_account_id ?? undefined },
        );
        if (!delivered.ok) continue; // paused のまま。送信失敗・不明を完了扱いしない。
      }
      // 次のステップへ進める
      const nextStep = steps.find((s) => s.step_order === enrollment.current_step + 1);

      if (nextStep) {
        // 次のステップの送信時刻を計算
        const nextSendAt = new Date(
          Date.now() + nextStep.delay_hours * 60 * 60 * 1000,
        ).toISOString();
        await updateEnrollment(env.DB, enrollment.enrollment_id, {
          status: 'active',
          current_step: nextStep.step_order,
          next_send_at: nextSendAt,
        });
      } else {
        // 最後のステップ = フロー完了
        await updateEnrollment(env.DB, enrollment.enrollment_id, {
          status: 'completed',
          completed_at: new Date().toISOString(),
          next_send_at: null,
        });
      }
    } catch (err) {
      console.error(`[FERMENT] フロー配信エラー: ${enrollment.enrollment_id}`, err);
    }
  }
}
