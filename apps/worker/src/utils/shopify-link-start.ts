/** Verify Shopify's App Proxy identity before issuing a short-lived LINE link. */
export interface ShopifyLinkStartEnv {
  SHOPIFY_APP_PROXY_SECRET?: string;
  SHOPIFY_SHOP_DOMAIN?: string;
  LINK_SHOPIFY_SIGNING_SECRET?: string;
  LINK_SHOPIFY_DISABLED?: string;
  LIFF_URL?: string;
}
const encoder = new TextEncoder();
async function hmacKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}
export function proxySignatureMessage(params: URLSearchParams): string {
  const values = new Map<string, string[]>();
  for (const [key, value] of params) {
    if (key !== 'signature') values.set(key, [...(values.get(key) ?? []), value]);
  }
  return [...values].map(([key, items]) => key + '=' + items.join(',')).sort().join('');
}
export async function verifyShopifyProxyCustomer(
  params: URLSearchParams, secret: string, expectedShop: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string | null> {
  if (!secret || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(expectedShop)) return null;
  for (const key of ['signature', 'shop', 'logged_in_customer_id', 'timestamp', 'path_prefix']) {
    if (params.getAll(key).length !== 1) return null;
  }
  const signature = params.get('signature')!;
  const customerId = params.get('logged_in_customer_id')!;
  const timestamp = params.get('timestamp')!;
  if (!/^[a-f0-9]{64}$/.test(signature) || !/^[1-9]\d*$/.test(customerId) || !/^\d+$/.test(timestamp)) return null;
  if (params.get('shop') !== expectedShop) return null;
  const issuedAt = Number(timestamp);
  if (!Number.isSafeInteger(issuedAt) || issuedAt < nowSeconds - 300 || issuedAt > nowSeconds + 60) return null;
  const bytes = Uint8Array.from(signature.match(/../g)!, (part) => parseInt(part, 16));
  const valid = await crypto.subtle.verify('HMAC', await hmacKey(secret, ['verify']), bytes, encoder.encode(proxySignatureMessage(params)));
  return valid ? customerId : null;
}
export async function createShopifyLinkUrl(
  customerId: string, secret: string, liffUrl: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!/^[1-9]\d*$/.test(customerId) || !secret) throw new Error('Invalid link configuration');
  const target = new URL(liffUrl);
  if (target.origin !== 'https://liff.line.me' || !/^\/[0-9]+-[a-zA-Z0-9]+$/.test(target.pathname) || target.username || target.password) {
    throw new Error('Invalid LIFF configuration');
  }
  const expires = String(nowSeconds + 300);
  const signed = await crypto.subtle.sign('HMAC', await hmacKey(secret, ['sign']), encoder.encode(customerId + ':' + expires));
  const signature = Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, '0')).join('');
  target.search = new URLSearchParams({ page: 'link-shopify', liffId: target.pathname.slice(1), shopifyCustomerId: customerId, expires, sig: signature }).toString();
  target.hash = '';
  return target.href;
}
export async function handleShopifyLinkStart(request: Request, env: ShopifyLinkStartEnv): Promise<Response> {
  const requestId = crypto.randomUUID();
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, private, max-age=0',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Request-Id': requestId,
  };
  const fail = (status: number, reason: string, message: string) => {
    console.warn('[shopify-link-start]', { requestId, reason });
    return new Response(JSON.stringify({ success: false, message, requestId }), { status, headers });
  };
  if (request.method !== 'GET') return fail(405, 'method', 'この操作は利用できません。');
  if (env.LINK_SHOPIFY_DISABLED === '1' || !env.SHOPIFY_APP_PROXY_SECRET || !env.LINK_SHOPIFY_SIGNING_SECRET || !env.SHOPIFY_SHOP_DOMAIN || !env.LIFF_URL) {
    return fail(503, 'not_ready', '現在LINE連携をご利用いただけません。時間をおいて再度お試しください。');
  }
  try {
    const customerId = await verifyShopifyProxyCustomer(new URL(request.url).searchParams, env.SHOPIFY_APP_PROXY_SECRET, env.SHOPIFY_SHOP_DOMAIN);
    if (!customerId) return fail(401, 'invalid_identity', '会員情報を確認できませんでした。マイページにログインし直してからお試しください。');
    const url = await createShopifyLinkUrl(customerId, env.LINK_SHOPIFY_SIGNING_SECRET, env.LIFF_URL);
    return new Response(JSON.stringify({ success: true, data: { url } }), { headers });
  } catch {
    return fail(503, 'unavailable', '現在LINE連携をご利用いただけません。時間をおいて再度お試しください。');
  }
}
