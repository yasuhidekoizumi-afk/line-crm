import { Hono } from 'hono';
import type { Env } from '../index.js';
import { authMiddleware } from '../middleware/auth.js';
import { gachaOdds } from '../utils/gacha.js';

/**
 * シナリオのガチャ・抽選ノード。
 *
 * 設定（賞と重み）と、実際の当選内訳を返す。
 * 「設定した確率」と「出た確率」を並べて見せるところが目的で、
 * 片方だけ見せると確率がおかしいときに気づけない。
 */

const scenarioGacha = new Hono<Env>();
scenarioGacha.use('/api/scenarios/*', authMiddleware);

interface PrizeRow {
  id: string;
  name: string;
  weight: number;
  tag_id: string | null;
  message_type: string;
  message_content: string;
  next_step_order: number | null;
}

// GET /api/scenarios/:id/steps/:stepId/gacha
scenarioGacha.get('/api/scenarios/:id/steps/:stepId/gacha', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const stepId = c.req.param('stepId');

    const step = await c.env.DB.prepare(
      'SELECT id, step_kind FROM scenario_steps WHERE id = ? AND scenario_id = ?',
    )
      .bind(stepId, scenarioId)
      .first<{ id: string; step_kind: string | null }>();

    if (!step) return c.json({ success: false, error: 'Step not found' }, 404);

    const prizes = await c.env.DB.prepare(
      `SELECT id, name, weight, tag_id, message_type, message_content, next_step_order
       FROM scenario_gacha_prizes WHERE step_id = ? ORDER BY name`,
    )
      .bind(stepId)
      .all<PrizeRow>();

    const draws = await c.env.DB.prepare(
      `SELECT prize_name, COUNT(*) AS n FROM scenario_gacha_draws
       WHERE step_id = ? GROUP BY prize_name`,
    )
      .bind(stepId)
      .all<{ prize_name: string; n: number }>();

    const recent = await c.env.DB.prepare(
      `SELECT d.prize_name, d.created_at, COALESCE(f.display_name, '（名前なし）') AS display_name
       FROM scenario_gacha_draws d
       LEFT JOIN friends f ON f.id = d.friend_id
       WHERE d.step_id = ?
       ORDER BY d.created_at DESC
       LIMIT 20`,
    )
      .bind(stepId)
      .all<{ prize_name: string; created_at: string; display_name: string }>();

    const rows = prizes.results ?? [];
    const totalDraws = (draws.results ?? []).reduce((sum, d) => sum + d.n, 0);
    const drawnByName = new Map((draws.results ?? []).map((d) => [d.prize_name, d.n]));
    const odds = gachaOdds(rows);

    return c.json({
      success: true,
      data: {
        stepId,
        stepKind: step.step_kind ?? 'message',
        prizes: rows.map((r) => ({
          id: r.id,
          name: r.name,
          weight: r.weight,
          tagId: r.tag_id,
          messageType: r.message_type,
          messageContent: r.message_content,
          nextStepOrder: r.next_step_order,
          // 設定上の確率と、実測の当選率を並べる
          configuredPct: odds.find((o) => o.id === r.id)?.pct ?? null,
          drawn: drawnByName.get(r.name) ?? 0,
          drawnPct:
            totalDraws > 0
              ? Math.round(((drawnByName.get(r.name) ?? 0) / totalDraws) * 10000) / 100
              : null,
        })),
        totalDraws,
        recentDraws: recent.results ?? [],
      },
    });
  } catch (err) {
    console.error('GET gacha error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

interface PrizeInput {
  name?: string;
  weight?: number;
  tagId?: string | null;
  messageType?: string;
  messageContent?: string;
  nextStepOrder?: number | null;
}

// PUT /api/scenarios/:id/steps/:stepId/gacha — 賞の入れ替え
scenarioGacha.put('/api/scenarios/:id/steps/:stepId/gacha', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const stepId = c.req.param('stepId');

    const body = await c.req
      .json<{ prizes?: PrizeInput[] }>()
      .catch(() => ({ prizes: [] as PrizeInput[] }));

    const prizes: PrizeInput[] = Array.isArray(body.prizes) ? body.prizes : [];
    if (prizes.length === 0) {
      return c.json({ success: false, error: '賞を1つ以上設定してください' }, 400);
    }

    for (const [i, prize] of prizes.entries()) {
      if (!prize.name?.trim()) {
        return c.json({ success: false, error: `${i + 1}番目の賞に名前がありません` }, 400);
      }
      if (!prize.messageContent?.trim()) {
        return c.json({ success: false, error: `${prize.name} のメッセージが空です` }, 400);
      }
      if (!Number.isFinite(prize.weight) || (prize.weight ?? 0) <= 0) {
        return c.json({ success: false, error: `${prize.name} の重みは1以上にしてください` }, 400);
      }
    }

    const names = new Set(prizes.map((p) => p.name!.trim()));
    if (names.size !== prizes.length) {
      return c.json({ success: false, error: '賞の名前が重複しています' }, 400);
    }

    const step = await c.env.DB.prepare(
      'SELECT id FROM scenario_steps WHERE id = ? AND scenario_id = ?',
    )
      .bind(stepId, scenarioId)
      .first<{ id: string }>();
    if (!step) return c.json({ success: false, error: 'Step not found' }, 404);

    // 既存の賞を入れ替える。抽選履歴（draws）は消さない（過去の実績を残す）。
    await c.env.DB.prepare('DELETE FROM scenario_gacha_prizes WHERE step_id = ?').bind(stepId).run();
    await c.env.DB.batch(
      prizes.map((prize) =>
        c.env.DB.prepare(
          `INSERT INTO scenario_gacha_prizes (id, step_id, name, weight, tag_id, message_type, message_content, next_step_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          `gp_${crypto.randomUUID()}`,
          stepId,
          prize.name!.trim(),
          Math.round(prize.weight as number),
          prize.tagId ?? null,
          prize.messageType ?? 'text',
          prize.messageContent!,
          prize.nextStepOrder ?? null,
        ),
      ),
    );

    await c.env.DB.prepare("UPDATE scenario_steps SET step_kind = 'gacha' WHERE id = ?")
      .bind(stepId)
      .run();

    return c.json({ success: true, data: { stepId, stepKind: 'gacha', prizes: prizes.length } });
  } catch (err) {
    console.error('PUT gacha error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/scenarios/:id/steps/:stepId/gacha — 通常のステップに戻す
scenarioGacha.delete('/api/scenarios/:id/steps/:stepId/gacha', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const stepId = c.req.param('stepId');
    const step = await c.env.DB.prepare(
      'SELECT id FROM scenario_steps WHERE id = ? AND scenario_id = ?',
    )
      .bind(stepId, scenarioId)
      .first<{ id: string }>();
    if (!step) return c.json({ success: false, error: 'Step not found' }, 404);

    await c.env.DB.prepare('DELETE FROM scenario_gacha_prizes WHERE step_id = ?').bind(stepId).run();
    await c.env.DB.prepare("UPDATE scenario_steps SET step_kind = 'message' WHERE id = ?")
      .bind(stepId)
      .run();
    return c.json({ success: true, data: { stepId, stepKind: 'message' } });
  } catch (err) {
    console.error('DELETE gacha error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { scenarioGacha };
