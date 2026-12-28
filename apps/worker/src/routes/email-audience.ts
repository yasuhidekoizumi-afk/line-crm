import { Hono } from 'hono';
import type { Env } from '../index.js';
import { authMiddleware } from '../middleware/auth.js';
import { getShopifyAdminToken } from '../utils/shopify-token.js';
import { getEmailAudience, syncEmailContacts } from '../services/email-audience.js';
import { probeConsentRead } from '../services/consent-sync-diagnostic.js';
import { getCrossChannelAudience, getEmailHoldoutReport, sendCrossChannelEmail } from '../services/cross-channel-email.js';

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

// Explicit admin-only read diagnostic; no consent writes or delivery actions.
emailAudience.get('/api/email/consent-diagnostic', authMiddleware, async c=>{
  const staff=c.get('staff');
  if(!staff||!['owner','admin'].includes(staff.role))return c.json({success:false,error:'管理者権限が必要です'},403);
  const domain=c.env.SHOPIFY_SHOP_DOMAIN;
  if(!domain||domain.toLowerCase()!=='yasuhide-koizumi.myshopify.com')return c.json({success:false,error:'対象ショップを確認できません'},503);
  const staticToken=c.env.SHOPIFY_ADMIN_TOKEN;
  const resolved=await getShopifyAdminToken(c.env).catch(()=>null);
  const cronProbe=await probeConsentRead(domain,staticToken);
  const resolvedProbe=resolved===staticToken?cronProbe:await probeConsentRead(domain,resolved);
  return c.json({success:true,data:{cronCredentialPath:'static',cronProbe,resolvedProbe,
    credentialPathDifference:resolved!==staticToken,
    // Diagnostic success never means consent is complete/fresh or sends are allowed.
    meaning:'read_probe_only_not_delivery_permission'}});
});

// POST /api/email/sync-consent — Shopify から同意状態を取得（1回で全件は終わらない）
emailAudience.post('/api/email/sync-consent', authMiddleware, async (c) => {
  const staff = c.get("staff");
  if (!staff || !["owner", "admin"].includes(staff.role)) return c.json({ success: false, error: "管理者権限が必要です" }, 403);
  const token = await getShopifyAdminToken(c.env);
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

// GET /api/email/cross-channel/audience — LINE未到達 × メール同意の対象者
emailAudience.get('/api/email/cross-channel/audience', authMiddleware, async (c) => {
  try {
    const limit = Number(c.req.query('limit') ?? '50');
    return c.json({
      success: true,
      data: await getCrossChannelAudience(c.env.DB, { limit: Number.isFinite(limit) ? limit : 50 }),
    });
  } catch (err) {
    console.error('GET /api/email/cross-channel/audience error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/email/cross-channel/send — 実送信（dryRun 既定 true）
emailAudience.post('/api/email/cross-channel/send', authMiddleware, async (c) => {
  const staff = c.get('staff');
  if (!staff || !['owner', 'admin'].includes(staff.role)) return c.json({ success: false, error: '管理者権限が必要です' }, 403);
  const body = await c.req
    .json<{ subject?: string; html?: string; dryRun?: boolean; limit?: number; dedupeDays?: number; holdoutPct?: number }>()
    .catch(() => ({} as { subject?: string; html?: string; dryRun?: boolean; limit?: number; dedupeDays?: number; holdoutPct?: number }));

  if (!body.subject || !body.html) {
    return c.json({ success: false, error: 'subject と html は必須です' }, 400);
  }

  try {
    const result = await sendCrossChannelEmail(c.env.DB, c.env, {
      subject: body.subject,
      html: body.html,
      dryRun: body.dryRun,
      limit: body.limit,
      dedupeDays: body.dedupeDays,
      holdoutPct: body.holdoutPct,
    });
    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('POST /api/email/cross-channel/send error:', err);
    return c.json(
      { success: false, error: err instanceof Error ? err.message : 'Internal server error' },
      500,
    );
  }
});

// GET /api/email/holdout-report?sendId=...&days=7 — メール送信の増分
emailAudience.get('/api/email/holdout-report', authMiddleware, async (c) => {
  const sendId = c.req.query('sendId');
  if (!sendId) return c.json({ success: false, error: 'sendId は必須です' }, 400);
  const days = Number(c.req.query('days') ?? '7');
  try {
    return c.json({
      success: true,
      data: await getEmailHoldoutReport(c.env.DB, sendId, Number.isFinite(days) ? days : 7),
    });
  } catch (err) {
    console.error('GET /api/email/holdout-report error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { emailAudience };

