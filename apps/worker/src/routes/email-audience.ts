import { Hono } from 'hono';
import type { Env } from '../index.js';
import { authMiddleware } from '../middleware/auth.js';
import { getEmailAudience, syncEmailContacts } from '../services/email-audience.js';

const emailAudience = new Hono<Env>();

/**
 * メール到達可能性の台帳。
 *
 * 目的: 「LINEで届かない人に、メールで何人到達できるか」を毎回の推測ではなく数字で持つ。
 * D1 の customers.subscribed_email は LINE 側のフラグが混ざるため、Shopify の
 * emailMarketingConsent を正とする。送信可否は email_contacts.email_state だけで判断する。
 */

// GET /api/email/audience — 現時点の到達可能数
emailAudience.get('/api/email/audience', authMiddleware, async (c) => {
  try {
    return c.json({ success: true, data: await getEmailAudience(c.env.DB) });
  } catch (err) {
    console.error('GET /api/email/audience error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/email/sync-consent — Shopify から同意状態を取得（1回で全件は終わらない）
emailAudience.post('/api/email/sync-consent', authMiddleware, async (c) => {
  const token = c.env.SHOPIFY_ADMIN_TOKEN;
  const shopDomain = c.env.SHOPIFY_SHOP_DOMAIN;
  if (!token || !shopDomain) {
    // 未設定を「同期スキップ（成功）」にしない。設定漏れは500で止める。
    return c.json({ success: false, error: 'SHOPIFY_ADMIN_TOKEN / SHOPIFY_SHOP_DOMAIN が未設定です' }, 500);
  }

  const body = await c.req
    .json<{ maxPages?: number }>()
    .catch(() => ({ maxPages: undefined }));

  try {
    const result = await syncEmailContacts(c.env.DB, {
      shopDomain,
      token,
      maxPages: body.maxPages,
    });
    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('POST /api/email/sync-consent error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { emailAudience };
