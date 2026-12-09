import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createShopifyLinkUrl, handleShopifyLinkStart, verifyShopifyProxyCustomer } from '../src/utils/shopify-link-start.ts';
const SECRET = 'test-proxy-secret';
const SHOP = 'test-shop.myshopify.com';
const NOW = 1800000000;
const env = { SHOPIFY_APP_PROXY_SECRET: SECRET, LINK_SHOPIFY_SIGNING_SECRET: 'test-link-secret', SHOPIFY_SHOP_DOMAIN: SHOP, LIFF_URL: 'https://liff.line.me/123456-AbCd' };
function signed(changes: Record<string, string> = {}, now = NOW) {
  const params = new URLSearchParams({ shop: SHOP, logged_in_customer_id: '12345', path_prefix: '/apps/oryzae-line', timestamp: String(now), ...changes });
  const message = [...new Set(params.keys())].map(key => key + '=' + params.getAll(key).join(',')).sort().join('');
  params.set('signature', createHmac('sha256', SECRET).update(message).digest('hex'));
  return params;
}
test('official Shopify signature example and duplicate extra parameters', async () => {
  const params = new URLSearchParams('extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=1&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb');
  assert.equal(await verifyShopifyProxyCustomer(params, 'hush', 'shop-name.myshopify.com', 1317327555), '1');
});
test('only verified logged-in customer is accepted', async () => {
  assert.equal(await verifyShopifyProxyCustomer(signed(), SECRET, SHOP, NOW), '12345');
});
for (const key of ['shop', 'logged_in_customer_id', 'timestamp', 'path_prefix']) {
  test('reject tampered ' + key, async () => {
    const params = signed(); params.set(key, key === 'logged_in_customer_id' ? '99999' : 'tampered');
    assert.equal(await verifyShopifyProxyCustomer(params, SECRET, SHOP, NOW), null);
  });
  test('reject duplicate ' + key, async () => {
    const params = signed(); params.append(key, params.get(key)!);
    assert.equal(await verifyShopifyProxyCustomer(params, SECRET, SHOP, NOW), null);
  });
}
test('missing, invalid, duplicate signature and wrong key are rejected', async () => {
  for (const value of ['', 'z'.repeat(64), '0'.repeat(64)]) {
    const params = signed(); params.set('signature', value);
    assert.equal(await verifyShopifyProxyCustomer(params, SECRET, SHOP, NOW), null);
  }
  const params = signed(); params.append('signature', params.get('signature')!);
  assert.equal(await verifyShopifyProxyCustomer(params, SECRET, SHOP, NOW), null);
  assert.equal(await verifyShopifyProxyCustomer(signed(), 'wrong', SHOP, NOW), null);
});
test('reject guest, other shop, expired and future requests', async () => {
  for (const changes of [{ logged_in_customer_id: '' }, { shop: 'other.myshopify.com' }, { timestamp: String(NOW - 301) }, { timestamp: String(NOW + 61) }]) {
    assert.equal(await verifyShopifyProxyCustomer(signed(changes), SECRET, SHOP, NOW), null);
  }
});
test('issue five-minute signature compatible with existing link API', async () => {
  const url = new URL(await createShopifyLinkUrl('12345', env.LINK_SHOPIFY_SIGNING_SECRET, env.LIFF_URL, NOW));
  assert.equal(url.origin, 'https://liff.line.me');
  assert.equal(url.searchParams.get('expires'), String(NOW + 300));
  assert.equal(url.searchParams.get('shopifyCustomerId'), '12345');
  assert.equal(url.searchParams.get('sig'), createHmac('sha256', env.LINK_SHOPIFY_SIGNING_SECRET).update('12345:' + (NOW + 300)).digest('hex'));
});
test('reject external and invalid LIFF URLs', async () => {
  for (const target of ['https://evil.example/123456-AbCd', 'https://liff.line.me.evil.example/123456-AbCd', 'http://liff.line.me/123456-AbCd', 'https://user:pass@liff.line.me/123456-AbCd', 'https://liff.line.me/']) {
    await assert.rejects(createShopifyLinkUrl('12345', 'secret', target, NOW));
  }
});
test('ignore self-reported identity and redirect; prohibit caching', async () => {
  const params = signed({ shopifyCustomerId: '99999', returnTo: 'https://evil.example' }, Math.floor(Date.now() / 1000));
  const response = await handleShopifyLinkStart(new Request('https://worker.example/api/liff/shopify-link/start?' + params), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control')!, /no-store/);
  const body = await response.json();
  const url = new URL(body.data.url);
  assert.equal(url.searchParams.get('shopifyCustomerId'), '12345');
  assert.equal(url.searchParams.has('returnTo'), false);
});
test('fail closed when unconfigured, disabled or unsigned; no internal data', async () => {
  for (const partial of [{ SHOPIFY_APP_PROXY_SECRET: undefined }, { LINK_SHOPIFY_SIGNING_SECRET: undefined }, { LIFF_URL: undefined }, { SHOPIFY_SHOP_DOMAIN: undefined }, { LINK_SHOPIFY_DISABLED: '1' }]) {
    assert.equal((await handleShopifyLinkStart(new Request('https://worker.example/api/liff/shopify-link/start'), { ...env, ...partial })).status, 503);
  }
  const response = await handleShopifyLinkStart(new Request('https://worker.example/api/liff/shopify-link/start?shopifyCustomerId=99999'), env);
  assert.equal(response.status, 401);
  assert.doesNotMatch(await response.text(), /99999|secret|signature|stack|worker\.example/);
});
test('error UI never includes debug payload, full URL or server response text', () => {
  const source = readFileSync(new URL('../src/client/link-shopify.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /collectDebugInfo|debug-info|copyDebugBtn|rawBody|json\?\.error|errorStack/);
  assert.match(source, /X-Request-Id/);
});
