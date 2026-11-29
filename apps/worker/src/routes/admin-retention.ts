import { Hono } from 'hono';
import { requireRole } from '../middleware/role-guard.js';
import { previewFriendRetention, runFriendRetention } from '../services/retention.js';
import type { Env } from '../index.js';

/**
 * 友だち解除後のPII保持バッチ（運用API）。
 *
 * 背景: 解除（ブロック・退会）は is_following=0 にするだけで、表示名・
 * 会話本文・メモが永久に残っていた（2026-11時点で解除済み20,406件）。
 *
 * 安全策:
 *   - POST の既定は dryRun=true（明示的に false を送らない限り削除しない）
 *   - owner のみ実行可能
 *   - 実行結果は retention_runs に残る
 */
const adminRetention = new Hono<Env>();

adminRetention.use('/api/admin/*', requireRole('owner'));

adminRetention.get('/api/admin/retention/preview', async (c) => {
  const daysRaw = c.req.query('days');
  const days = daysRaw ? Number(daysRaw) : undefined;
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
    return c.json({ success: false, error: 'days は正の数で指定してください' }, 400);
  }
  try {
    const preview = await previewFriendRetention(c.env, days);
    return c.json({
      success: true,
      data: {
        ...preview,
        note: 'is_following=0 かつ最終更新が cutoff より古く、PIIが残っている友だちの件数',
      },
    });
  } catch (error) {
    console.error('[retention] preview failed:', error);
    return c.json({ success: false, error: 'Failed to preview retention' }, 500);
  }
});

adminRetention.post('/api/admin/retention/run', async (c) => {
  const body = await c.req
    .json<{ dryRun?: boolean; days?: number }>()
    .catch(() => ({} as { dryRun?: boolean; days?: number }));

  const dryRun = body.dryRun !== false; // 既定は dry-run
  if (body.days !== undefined && (!Number.isFinite(body.days) || body.days <= 0)) {
    return c.json({ success: false, error: 'days は正の数で指定してください' }, 400);
  }

  try {
    const summary = await runFriendRetention(c.env, { dryRun, days: body.days });
    console.log('[retention] run', summary);
    return c.json({ success: true, data: summary });
  } catch (error) {
    console.error('[retention] run failed:', error);
    return c.json({ success: false, error: 'Failed to run retention' }, 500);
  }
});

adminRetention.get('/api/admin/retention/runs', async (c) => {
  try {
    const rows = await c.env.DB.prepare(
      `SELECT id, job, executed_at, dry_run, target_count, affected, cutoff_date, note
       FROM retention_runs ORDER BY executed_at DESC LIMIT 20`,
    ).all();
    return c.json({ success: true, data: rows.results ?? [] });
  } catch (error) {
    console.error('[retention] runs failed:', error);
    return c.json({ success: false, error: 'Failed to load retention runs' }, 500);
  }
});

export { adminRetention };
