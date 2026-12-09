import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const core = stripTypeScriptTypes(readFileSync(new URL('../src/services/liff-link-core.ts', import.meta.url), 'utf8'))
  .replace('export async function linkShopifyAndReward', 'async function linkShopifyAndReward')
  .replaceAll('await import(', 'await loader(');

function harness({ linked = false, history = null, social = false, enabled = true, rewardType = 'points', testFriendId = null, settingFails = false } = {}) {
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
    getLoyaltySetting: async (_db, key) => {
      if (key === 'line_link_completion_test_friend_id') {
        if (settingFails) throw new Error('Setting unavailable');
        return testFriendId;
      }
      return ({ link_bonus_enabled: enabled ? '1' : '0', link_reward_type: rewardType })[key] ?? null;
    },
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

for (const history of ['LINE連携ボーナス', 'LINE連携特典クーポン: OLD-COUPON']) {
  test(`selected account actually relinks after ${history} and sees completion`, async () => {
    const h = harness({ history, testFriendId: 'test-friend' });
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.equal(result.data.alreadyLinked, false);
    assert.equal(result.data.bonusAwarded, 0);
    assert.equal(result.data.couponCode, null);
    assert.deepEqual(h.point(), { friend_id: 'test-friend', shopify_customer_id: '123',
      balance: 758, limited_balance: 12, total_spent: 31729, rank: 'ゴールド' });
    assert.equal(h.transactions.length, 1);
    assert.equal(h.coupons(), 0);
    const html = renderResult('link-shopify', result.data);
    assert.match(html, /<h2>LINE連携完了！<\/h2>/);
    assert.doesNotMatch(html, /すでに連携済み/);
    const again = await h.run();
    assert.equal(again.data.alreadyLinked, true);
    assert.match(renderResult('link-shopify', again.data), /<h2>連携済みです<\/h2>/);
    assert.equal(h.transactions.length, 1);
  });
}

for (const testFriendId of [null, '', 'another-friend', 'test-friend-extra']) {
  test(`unselected account keeps production behavior (${testFriendId})`, async () => {
    const h = harness({ history: 'LINE連携ボーナス', testFriendId });
    const result = await h.run();
    assert.equal(result.data.alreadyLinked, true);
    assert.match(renderResult('link-shopify', result.data), /<h2>連携済みです<\/h2>/);
    assert.equal(h.point().balance, 758);
    assert.equal(h.transactions.length, 1);
  });
}

test('unavailable test setting falls back to normal behavior', async () => {
  const h = harness({ history: 'LINE連携ボーナス', testFriendId: 'test-friend', settingFails: true });
  assert.equal((await h.run()).data.alreadyLinked, true);
  assert.equal(h.transactions.length, 1);
});

for (const testFriendId of ['test-friend', 'another-friend']) {
  test(`SocialPLUS reward guard remains effective (${testFriendId})`, async () => {
    const h = harness({ social: true, testFriendId });
    const result = await h.run();
    assert.equal(result.data.alreadyLinked, testFriendId !== 'test-friend');
    assert.equal(result.data.bonusAwarded, 0);
    assert.equal(result.data.couponCode, null);
    assert.equal(h.transactions.length, 0);
    assert.equal(h.coupons(), 0);
  });
}

for (const rewardType of ['points', 'free_shipping']) {
  test(`new linking and ${rewardType} reward still run normally`, async () => {
    const h = harness({ rewardType, testFriendId: 'test-friend' });
    const result = await h.run();
    assert.equal(result.data.alreadyLinked, false);
    assert.equal(result.data.bonusAwarded, rewardType === 'points' ? 300 : 0);
    assert.equal(result.data.couponCode, rewardType === 'free_shipping' ? 'TEST-SHIPPING' : null);
    await h.run();
    assert.equal(h.transactions.length, 1);
    assert.equal(h.coupons(), rewardType === 'free_shipping' ? 1 : 0);
  });
}

for (const linked of [false, true]) {
  test(`selected account uses actual prior linkage even when rewards are disabled (${linked})`, async () => {
    const h = harness({ linked, enabled: false, testFriendId: 'test-friend' });
    assert.equal((await h.run()).data.alreadyLinked, linked);
    assert.equal(h.transactions.length, 0);
  });
}

