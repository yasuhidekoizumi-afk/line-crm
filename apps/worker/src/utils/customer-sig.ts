/**
 * 顧客向けAPI（マイページ系: ポイント残高/履歴/利用/特典交換）の本人確認ガード。
 *
 * 背景:
 *   これらのAPIは Shopify のマイページ(Liquid)から呼ばれるため管理画面の
 *   Bearer 認証を掛けられない。2026-11 時点の本番は `REQUIRE_CUSTOMER_SIG`
 *   も `LINK_SHOPIFY_SIGNING_SECRET` も未設定で、このガードが常に素通り
 *   していた（残高・累計購入額が未認証で取得できた）。
 *
 * メッセージ形式・有効期限・比較方式は utils/customer-sig-core.ts が持つ。
 * このファイルは Hono の Context を受けて監査ログを残す部分だけを担う。
 */

import type { Context } from 'hono';
import { recordAuthEvent } from '../services/auth-audit.js';
import { customerSigMode, verifyCustomerSignature } from './customer-sig-core.js';

export type { CustomerSigMode, SigEnv } from './customer-sig-core.js';
export { customerSigMode, verifyCustomerSignature };

/**
 * 顧客向けエンドポイントの先頭で呼ぶガード。
 * 通過なら null、拒否ならエラー Response を返す。
 */
export async function checkCustomerSig(
  // 各ルートの Env 型差を吸収するため最小限の形で受ける
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: Context<any>,
  shopifyCustomerId: string,
): Promise<Response | null> {
  const mode = customerSigMode(c.env);
  if (mode === 'off') return null;

  const secret = c.env.LINK_SHOPIFY_SIGNING_SECRET as string | undefined;
  if (!secret) {
    await recordAuthEvent(c, 'customer_sig', 'missing_secret', shopifyCustomerId);
    if (mode === 'enforce') {
      return c.json(
        {
          success: false,
          error: 'サーバ設定エラー（署名シークレット未設定）。管理者にお問い合わせください。',
        },
        503,
      );
    }
    return null;
  }

  const expires = c.req.query('expires');
  const sig = c.req.query('sig');

  if (!expires || !sig) {
    await recordAuthEvent(c, 'customer_sig', mode === 'enforce' ? 'deny' : 'would_deny', shopifyCustomerId);
    if (mode === 'enforce') {
      return c.json(
        { success: false, error: '本人確認情報がありません。マイページを開き直してください。' },
        401,
      );
    }
    return null;
  }

  const ok = await verifyCustomerSignature(secret, shopifyCustomerId, expires, sig);
  if (!ok) {
    await recordAuthEvent(c, 'customer_sig', mode === 'enforce' ? 'deny' : 'would_deny', shopifyCustomerId);
    if (mode === 'enforce') {
      return c.json(
        { success: false, error: '本人確認の有効期限が切れました。マイページを開き直してください。' },
        401,
      );
    }
    return null;
  }

  return null;
}
