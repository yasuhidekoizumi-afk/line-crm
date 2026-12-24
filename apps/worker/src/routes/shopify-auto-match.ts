import { isGlobalAdmin } from '../middleware/account-access.js';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth.js';
import { batchMatchAll, matchShopifyOrderToFriend, applyMatch } from '../services/shopify-matching.js';
import type { Env } from '../index.js';

const shopifyAutoMatch = new Hono<Env>();
shopifyAutoMatch.use('/api/shopify/auto-match/*', authMiddleware);

/**
 * customer_name カラムが存在するか安全にチェック
 */
async function hasCustomerNameColumn(db: D1Database): Promise<boolean> {
  try {
    await db.prepare(`SELECT customer_name FROM shopify_orders LIMIT 1`).first();
    return true;
  } catch {
    return false;
  }
}

// GET /api/shopify/auto-match/stats — 未マッチ注文の統計
shopifyAutoMatch.get('/api/shopify/auto-match/stats', async (c) => {
  try {
    const total = await c.env.DB
      .prepare(`SELECT COUNT(*) as n FROM shopify_orders WHERE friend_id IS NULL AND cancelled_at IS NULL`)
      .first<{ n: number }>();

    let withName = 0;
    const hasCN = await hasCustomerNameColumn(c.env.DB);
    if (hasCN) {
      const wn = await c.env.DB
        .prepare(`SELECT COUNT(*) as n FROM shopify_orders WHERE friend_id IS NULL AND cancelled_at IS NULL AND customer_name IS NOT NULL`)
        .first<{ n: number }>();
      withName = wn?.n ?? 0;
    }

    return c.json({
      success: true,
      data: {
        totalUnmatched: total?.n ?? 0,
        withName,
        withoutName: (total?.n ?? 0) - withName,
        customerNameColumnExists: hasCN,
      },
    });
  } catch (e) {
    return c.json({ success: false, error: String(e) }, 500);
  }
});

// POST /api/shopify/auto-match/run — バッチマッチング実行
shopifyAutoMatch.post('/api/shopify/auto-match/run', async (c) => {
  try {
    if (!isGlobalAdmin(c)) return c.json({ success: false, error: '管理者権限が必要です' }, 403);
    const body = await c.req.json<{ limit?: number }>().catch(() => ({} as { limit?: number }));
    // 顧客名は結果表示のみ。マッチングには既存の一意なShopify顧客IDを使用する。
    const hasCN = await hasCustomerNameColumn(c.env.DB);
    const result = await batchMatchAll(c.env.DB, {
      limit: body.limit ?? 500,
      useCustomerName: hasCN,
    });
    return c.json({ success: true, data: { ...result, customerNameColumnExists: hasCN } });
  } catch (e) {
    return c.json({ success: false, error: String(e) }, 500);
  }
});

// POST /api/shopify/auto-match/single — 単一注文マッチング（デバッグ用）
shopifyAutoMatch.post('/api/shopify/auto-match/single', async (c) => {
  try {
    if (!isGlobalAdmin(c)) return c.json({ success: false, error: '管理者権限が必要です' }, 403);
    const body = await c.req.json<{ shopifyOrderId: string }>();

    const hasCN = await hasCustomerNameColumn(c.env.DB);
    const nameCol = hasCN ? ', customer_name' : '';

    const order = await c.env.DB
      .prepare(`SELECT shopify_order_id, shopify_customer_id${nameCol}, email, phone FROM shopify_orders WHERE shopify_order_id = ?`)
      .bind(body.shopifyOrderId)
      .first();

    if (!order) return c.json({ success: false, error: 'Order not found' }, 404);

    const candidate = await matchShopifyOrderToFriend(c.env.DB, order as any);
    const applied = candidate ? await applyMatch(c.env.DB, body.shopifyOrderId, candidate.id, (order as any).shopify_customer_id) : false;
    return c.json({ success: true, data: { order, candidate, applied } });
  } catch (e) {
    return c.json({ success: false, error: String(e) }, 500);
  }
});

export { shopifyAutoMatch };
