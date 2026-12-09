import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const core = stripTypeScriptTypes(readFileSync(new URL('../src/services/liff-link-core.ts', import.meta.url), 'utf8'))
  .replace('export async function linkShopifyAndReward', 'async function linkShopifyAndReward')
  .replaceAll('await import(', 'await loader(');

function harness({ linked = false, history = null, social = false, enabled = true, rewardType = 'points' } = {}) {
  let point = { friend_id: 'test-friend', shopify_customer_id: linked ? '123' : null,
    balance: 758, limited_balance: 12, total_spent: 31729, rank: 'ゴールド' };
  const transactions = history ? [{ reason: history, points: 0 }] : [];
  let coupons = 0;
  const db = {
    prepare(sql) {
      return {
        bind(id) { assert.equal(id, 'test-friend'); return this; },
        async first() {
          if (sql.includes('SELECT 1 FROM loyalty_transactions')) {
            return transactions.some(t => t.reason === 'LINE連携ボーナス' || t.reason.startsWith('LINE連携特典クーポン')) ? { '1': 1 } : null;
          }
          if (sql.includes('SELECT channel_access_token')) return null;
          assert.fail('Unexpected SQL: ' + sql);
        },
      };
    },
  };
  const deps = {
    getLoyaltyPoint: async () => ({ ...point }),
    getLoyaltyPointByShopifyCustomerId: async () => point.shopify_customer_id === '123' ? { ...point } : null,
    getLoyaltySetting: async (_db, key) => ({ link_bonus_enabled: enabled ? '1' : '0', link_reward_type: rewardType })[key] ?? null,
    upsertLoyaltyPoint: async (_db, _id, update) => { point = { ...point, balance: update.balance,
      total_spent: update.totalSpent, rank: update.rank, shopify_customer_id: update.shopifyCustomerId }; },
    addLoyaltyTransaction: async (_db, tx) => { transactions.push(tx); },
  };
  const loader = async name => {
    if (name === '@line-crm/db') return deps;
    if (name === './loyalty-backfill.js') return { backfillPendingOrders: async () => ({ processed: 0, totalPointsAwarded: 0 }) };
    if (name === '../utils/socialplus-check.js') return { isAlreadyLinkedViaSocialPlus: async () => ({ linked: social }) };
    if (name === './link-reward-coupon.js') return { issueFreeShippingCoupon: async () => {
      coupons++; return { ok: true, code: 'TEST-SHIPPING', endsAt: null };
    } };
    if (name === '@line-crm/line-sdk') return { LineClient: class { constructor() { assert.fail('No notifications in test'); } } };
    assert.fail('Unexpected module: ' + name);
  };
  const fn = new Function('loader', core + '\nreturn linkShopifyAndReward;')(loader);
  return { run: () => fn({ DB: db }, { id: 'test-friend' }, '123', { lineUserId: null }),
    point: () => point, transactions, coupons: () => coupons };
}

function renderResult(client, data) {
  const source = stripTypeScriptTypes(readFileSync(new URL(`../src/client/${client}.ts`, import.meta.url), 'utf8'));
  const start = source.indexOf('function showSuccess(');
  const end = source.indexOf('\nfunction showError(', start);
  assert.ok(start >= 0 && end > start);
  let html = '';
  new Function('render', 'document', 'escapeHtml', source.slice(start, end) + '\nreturn showSuccess;')(
    value => { html = value; }, { getElementById: () => null }, value => value,
  )(data);
  return html;
}

for (const client of ['link-shopify', 'email-link']) {
  for (const history of ['LINE連携ボーナス', 'LINE連携特典クーポン: OLD-COUPON']) {
    test(`${client}: relinking after ${history} shows completion and preserves rewards`, async () => {
      const h = harness({ history });
      const result = await h.run();
      assert.equal(result.ok, true);
      assert.equal(result.data.alreadyLinked, false);
      assert.equal(result.data.linkRewardPreviouslyReceived, true);
      assert.equal(result.data.bonusAwarded, 0);
      assert.equal(result.data.couponCode, null);
      assert.equal(h.point().shopify_customer_id, '123');
      assert.equal(h.point().balance, 758);
      assert.equal(h.point().limited_balance, 12);
      assert.equal(h.point().rank, 'ゴールド');
      assert.equal(h.point().total_spent, 31729);
      assert.equal(h.transactions.length, 1);
      assert.equal(h.coupons(), 0);
      const html = renderResult(client, result.data);
      assert.match(html, /<h2>LINE連携完了！<\/h2>/);
      assert.match(html, /再付与はありません/);
      assert.doesNotMatch(html, /すでに連携済みのアカウント/);
      const again = await h.run();
      assert.equal(again.data.alreadyLinked, true);
      assert.match(renderResult(client, again.data), /<h2>連携済みです<\/h2>/);
      assert.equal(h.transactions.length, 1);
    });
  }
  for (const rewardType of ['points', 'free_shipping']) {
    test(`${client}: first link awards ${rewardType} once and shows completion`, async () => {
      const h = harness({ rewardType });
      const result = await h.run();
      assert.equal(result.data.alreadyLinked, false);
      assert.equal(result.data.linkRewardPreviouslyReceived, false);
      assert.match(renderResult(client, result.data), /<h2>LINE連携完了！<\/h2>/);
      assert.equal(result.data.bonusAwarded, rewardType === 'points' ? 300 : 0);
      assert.equal(result.data.couponCode, rewardType === 'free_shipping' ? 'TEST-SHIPPING' : null);
      await h.run();
      assert.equal(h.transactions.length, 1);
      assert.equal(h.coupons(), rewardType === 'free_shipping' ? 1 : 0);
    });
  }
  test(`${client}: SocialPLUS migration completes without another reward`, async () => {
    const h = harness({ social: true });
    const result = await h.run();
    assert.equal(result.data.alreadyLinked, false);
    assert.equal(result.data.linkRewardPreviouslyReceived, true);
    assert.equal(result.data.alreadyLinkedSource, 'crm_plus');
    assert.equal(h.transactions.length, 0);
    const html = renderResult(client, result.data);
    assert.match(html, /<h2>LINE連携完了！<\/h2>/);
    assert.match(html, /初回連携特典の対象外/);
  });
  for (const linked of [false, true]) {
    test(`${client}: disabled rewards do not decide current linkage (${linked})`, async () => {
      const result = await harness({ linked, enabled: false }).run();
      assert.equal(result.data.alreadyLinked, linked);
      assert.equal(result.data.linkRewardPreviouslyReceived, false);
      const html = renderResult(client, result.data);
      assert.match(html, linked ? /<h2>連携済みです<\/h2>/ : /<h2>LINE連携完了！<\/h2>/);
      assert.doesNotMatch(html, /受け取り済み/);
    });
  }
}
