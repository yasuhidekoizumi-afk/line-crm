/**
 * 顧客向けAPI本人確認の中核ロジック（副作用なし・依存なし）。
 *
 * checkCustomerSig（監査ログ付きのガード）から呼ばれる。ログや Hono の
 * Context に依存しないため、node --test から直接検証できる。
 *
 * 仕組み:
 *   Shopifyテーマ(Liquid)が LINK_SHOPIFY_SIGNING_SECRET で
 *   HMAC-SHA256("{shopifyCustomerId}:{expires}") を生成し、クエリ
 *   ?expires=<UNIX秒>&sig=<hex> として付与する。Liquid の {{ customer.id }}
 *   はサーバ側でログイン本人のIDに解決されるため、有効な署名＝本人。
 */

export type CustomerSigMode = 'off' | 'log' | 'enforce';

export interface SigEnv {
  CUSTOMER_SIG_MODE?: string;
  REQUIRE_CUSTOMER_SIG?: string;
  LINK_SHOPIFY_SIGNING_SECRET?: string;
}

/**
 *   off     署名を見ない（旧挙動。非常停止用）
 *   log     検証して失敗を監査ログに残すが通す（テーマ展開直後の観測用）
 *   enforce 署名必須（本番の目標状態・既定）
 */
export function customerSigMode(env: SigEnv): CustomerSigMode {
  const raw = (env.CUSTOMER_SIG_MODE ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'log' || raw === 'enforce') return raw;
  if (raw) return 'enforce';
  // 未設定は enforce（フェイルクローズ）。
  // 「設定し忘れ＝素通り」が今回の事故の原因だったため、既定は閉じる側に置く。
  return 'enforce';
}

function base64DecodedHex(sig: string): string | null {
  try {
    const normalized = sig.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const bin = atob(padded);
    return Array.from(bin)
      .map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 署名を検証する。hex（Liquid の hmac_sha256 の出力）を主とし、
 * base64 で渡されても受けられるようにする（テーマ実装の揺れで全顧客の
 * ポイント機能が止まるのを避けるため）。
 */
export async function verifyCustomerSignature(
  secret: string,
  shopifyCustomerId: string,
  expires: string,
  sig: string,
): Promise<boolean> {
  const expiresNum = Number(expires);
  if (!Number.isFinite(expiresNum)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (expiresNum < nowSec) return false;
  if (expiresNum > nowSec + 60 * 30) return false;

  const message = `${shopifyCustomerId}:${expires}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  const expected = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const candidates = [sig.trim().toLowerCase(), base64DecodedHex(sig)].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );

  return candidates.some((candidate) => constantTimeEqualHex(expected, candidate));
}
