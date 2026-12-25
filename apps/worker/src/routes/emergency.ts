import { Hono } from 'hono';
import type { Env } from '../index.js';
import { ensureReminderDeliveryClaims } from '@line-crm/db';
import { countLoyaltyCancellationReviews } from '../services/loyalty-cancellation.js';
import {
  areLineBroadcastsPaused,
  getLineDeliverySafetyStatus,
  setLineBroadcastsPaused,
} from '../services/delivery-safety.js';

const emergency = new Hono<Env>();

// 全アカウントに影響する操作はグローバル管理者のみ。
emergency.use("/api/emergency/*", async (c, next) => {
  const staff = c.get("staff");
  if (!staff || !["owner", "admin"].includes(staff.role)) {
    return c.json({ success: false, error: "管理者権限が必要です" }, 403);
  }
  return next();
});

emergency.get('/api/emergency/status', async (c) => {
  try {
    const paused = await areLineBroadcastsPaused(c.env.DB);
    const safety = await getLineDeliverySafetyStatus(c.env.DB, null);
    const scheduled = await c.env.DB
      .prepare(`SELECT COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN scheduled_at IS NULL OR julianday(scheduled_at) IS NULL OR julianday(scheduled_at) <= julianday('now') THEN 1 ELSE 0 END), 0) AS due_or_invalid
        FROM broadcasts WHERE status = 'scheduled'`)
      .first<{ count: number; due_or_invalid: number }>();
    await ensureReminderDeliveryClaims(c.env.DB);
    const [pausedSteps, pendingReminders, pointCancellationReviews] = await Promise.all([
      c.env.DB.prepare("SELECT COUNT(*) AS count FROM friend_scenarios WHERE status = 'paused'").first<{ count: number }>(),
      c.env.DB.prepare(`SELECT COUNT(*) AS count FROM (
        SELECT friend_reminder_id, reminder_step_id FROM friend_reminder_delivery_claims cl
        WHERE NOT EXISTS (SELECT 1 FROM friend_reminder_deliveries d WHERE d.friend_reminder_id = cl.friend_reminder_id AND d.reminder_step_id = cl.reminder_step_id)
        UNION SELECT friend_reminder_id, reminder_step_id FROM friend_reminder_delivery_holds
      )`).first<{ count: number }>(),
      countLoyaltyCancellationReviews(c.env.DB),
    ]);
    return c.json({
      success: true,
      data: {
        paused,
        riskLevel: safety.riskLevel,
        recentUnfollows: safety.recentUnfollows,
        scheduledBroadcasts: scheduled?.count ?? 0,
        dueOrInvalidBroadcasts: scheduled?.due_or_invalid ?? 0,
        pausedScenarioEnrollments: pausedSteps?.count ?? 0,
        reminderDeliveriesAwaitingReview: pendingReminders?.count ?? 0,
        pointCancellationReviews,
        legacyPointRollbackBlocked: pointCancellationReviews > 0,
      },
    });
  } catch (err) {
    console.error('GET /api/emergency/status error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

emergency.post('/api/emergency/stop-broadcasts', async (c) => {
  try {
    await setLineBroadcastsPaused(c.env.DB, true);
    return c.json({
      success: true,
      data: {
        paused: true,
        unscheduledBroadcasts: 0,
      },
    });
  } catch (err) {
    console.error('POST /api/emergency/stop-broadcasts error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

emergency.post('/api/emergency/resume-broadcasts', async (c) => {
  try {
    const body = await c.req.json<{ acknowledgePendingDeliveries?: boolean }>().catch(() => null);
    if (body?.acknowledgePendingDeliveries !== true) {
      return c.json({ success: false, error: '再開前に予約・期限超過・定期配信を確認してください' }, 400);
    }
    await setLineBroadcastsPaused(c.env.DB, false);
    return c.json({ success: true, data: { paused: false } });
  } catch (err) {
    console.error('POST /api/emergency/resume-broadcasts error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { emergency };
