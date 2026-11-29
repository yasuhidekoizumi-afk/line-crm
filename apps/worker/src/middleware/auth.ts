import type { Context, Next } from 'hono';
import { authenticateStaffKey, touchStaffKeyUsage } from '@line-crm/db';
import { recordAuthEvent } from '../services/auth-audit.js';
import type { Env } from '../index.js';

/**
 * 定数時間比較。env の運用キー（API_KEY）は不透明な長文字列なので、
 * 単純な === だと理論上タイミング差が出る。長さの差も漏らさないよう
 * 最大長で走査する。
 */
async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function authMiddleware(c: Context<Env>, next: Next): Promise<Response | void> {
  const path = new URL(c.req.url).pathname;
  const method = c.req.method;
  if (
    path === '/webhook' ||
    path === '/docs' ||
    path === '/openapi.json' ||
    path === '/api/affiliates/click' ||
    path.startsWith('/t/') ||
    path.startsWith('/r/') ||
    path.startsWith('/images/') ||
    path.startsWith('/api/liff/') ||
    path.startsWith('/api/shop/') ||
    path.startsWith('/auth/') ||
    path === '/api/integrations/stripe/webhook' ||
    path.startsWith('/api/shopify/webhooks/') ||
    (method === 'POST' && /^\/api\/webhooks\/incoming\/[^/]+\/receive$/.test(path)) ||
    path.match(/^\/api\/forms\/[^/]+\/submit$/) ||
    // フォーム定義の「閲覧」は埋め込みフォーム(client/form.ts)が無認証で使うため公開を維持。
    // 作成・更新・削除(PUT/PATCH/DELETE)は管理APIなので Bearer 認証を必須にする。
    method === 'GET' && path.match(/^\/api\/forms\/[^/]+$/) ||
    // 会員ポイント系。本人確認は各ルートの checkCustomerSig が担う（本番は enforce）。
    // ここは「認証なしで何が届くか」を明示して管理する場所:
    //   残高・累計購入額・履歴・ポイント利用(redeem)・コード取消・誕生日書換
    // 追加するときは checkCustomerSig を必ずルート側に入れること。
    path.match(/^\/api\/loyalty\/shopify\/[^/]+$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/redeem$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/cancel-code$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/redemption-reservations$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/redemption-reservations\/reapply$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/redemption-reservations\/cancel$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/history$/) ||
    path.match(/^\/api\/loyalty\/shopify\/[^/]+\/profile-birthday$/) ||
    path === '/api/loyalty/campaign-award' ||
    path.match(/^\/api\/pay-forward\/[^/]+$/) ||
    path === '/api/pay-forward/claim' ||
    path === '/api/rewards' ||
    path === '/api/internal/scheduled-broadcasts/run' ||
    path.match(/^\/api\/rewards\/[^/]+\/exchange$/) ||
    path.startsWith('/email/unsubscribe') ||
    path.startsWith('/email/view/') ||
    path === '/webhook/resend' ||
    path.startsWith('/webhook/shopify/') ||
    path.startsWith('/forms/') ||
    path.startsWith('/reviews/') ||
    path.startsWith('/g/') ||
    path.startsWith('/api/egift/gifts/') ||
    // 贈り主の応募はLIFF（無認証）から投稿する。GET系の管理APIはBearer認証のまま。
    (method === 'POST' && path === '/api/egift/applications') ||
    path === '/email/optin-confirm' ||
    path === '/api/ferment/phase5/double-optin/confirm' ||
    path === '/api/ferment/phase5/gdpr/request' ||
    path === '/webhooks/gmail'
  ) {
    return next();
  }

  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    await recordAuthEvent(c, 'staff_key', 'deny');
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }

  const token = authHeader.slice('Bearer '.length);

  // 1) スタッフキー（074 以降はSHA-256ハッシュ照合。平文は保存しない）
  const result = await authenticateStaffKey(c.env.DB, token);
  if (result && !result.expired) {
    c.set('staff', { id: result.staff.id, name: result.staff.name, role: result.staff.role });
    if (result.legacyUpgraded) {
      await recordAuthEvent(c, 'staff_key_legacy', 'legacy_upgrade', result.staff.id);
    }
    try {
      c.executionCtx.waitUntil(touchStaffKeyUsage(c.env.DB, result.staff.id));
    } catch {
      /* テスト環境など executionCtx が無い場合は無視 */
    }
    return next();
  }

  if (result?.expired) {
    await recordAuthEvent(c, 'staff_key_expired', 'deny', result.staff.id);
  }

  // 2) 運用キー（wrangler secret API_KEY）。owner相当。
  //    MCP/CLI の自動化が使うため残すが、利用は必ず監査ログに残す。
  const envKey = c.env.API_KEY;
  if (envKey && (await timingSafeEqualString(token, envKey))) {
    await recordAuthEvent(c, 'env_key', 'allow_privileged', 'env-owner');
    c.set('staff', { id: 'env-owner', name: 'Owner', role: 'owner' });
    return next();
  }

  await recordAuthEvent(c, 'staff_key', 'deny');
  return c.json({ success: false, error: 'Unauthorized' }, 401);
}
