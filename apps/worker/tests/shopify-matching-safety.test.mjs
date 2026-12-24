import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { matchShopifyOrderToFriend, applyMatch, batchMatchAll } from '../src/services/shopify-matching.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE friends(id TEXT PRIMARY KEY, display_name TEXT);
    CREATE TABLE loyalty_points(friend_id TEXT, shopify_customer_id TEXT);
    CREATE TABLE shopify_orders(shopify_order_id TEXT PRIMARY KEY, shopify_customer_id TEXT,
      customer_name TEXT, email TEXT, phone TEXT, friend_id TEXT, cancelled_at TEXT, processed_at TEXT);
    INSERT INTO friends VALUES ('f1','同姓同名'), ('f2','同姓同名');
    INSERT INTO loyalty_points VALUES ('f1','10');
    INSERT INTO shopify_orders VALUES ('o1','10','同姓同名','a@example.test','09000000000',NULL,NULL,'2026-12-24'),
      ('o2','20','同姓同名','a@example.test','09000000000',NULL,NULL,'2026-12-25');
  `);
  const db = { prepare(sql) {
    return { bind(...values) {
      const stmt = sqlite.prepare(sql);
      const params = /\?\d+/.test(sql) ? [Object.fromEntries(values.map((value, i) => ['?' + (i+1), value]))] : values;
      return {
        async all() { return { results: stmt.all(...params) }; },
        async run() { return { meta: { changes: Number(stmt.run(...params).changes) } }; }
      };
    } };
  } };
  const order = id => sqlite.prepare('SELECT * FROM shopify_orders WHERE shopify_order_id=?').get(id);
  return { db, sqlite, order };
}

test('同姓同名・電話・メールだけでは自動紐付けしない', async () => {
  const { db, order } = fixture();
  assert.equal(await matchShopifyOrderToFriend(db, order('o2')), null);
  assert.equal(await applyMatch(db, 'o2', 'f1', '20'), false);
});

test('既存の一意な顧客IDのみ紐付け、会員情報を書き換えない', async () => {
  const { db, sqlite, order } = fixture();
  assert.equal((await matchShopifyOrderToFriend(db, order('o1'))).id, 'f1');
  const result = await batchMatchAll(db, { limit: 1, useCustomerName: true });
  assert.equal(result.matched, 1);
  assert.equal(order('o1').friend_id, 'f1');
  assert.equal(order('o2').friend_id, null);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM loyalty_points').get().n, 1);
  assert.equal(await applyMatch(db, 'o1', 'f1', '10'), false);
});

test('取得後の競合・注文ID差し替え・既存紐付けを上書きしない', async () => {
  const { db, sqlite, order } = fixture();
  assert.equal((await matchShopifyOrderToFriend(db, order('o1'))).id, 'f1');
  sqlite.exec("INSERT INTO loyalty_points VALUES ('f2','10')");
  assert.equal(await matchShopifyOrderToFriend(db, order('o1')), null);
  assert.equal(await applyMatch(db, 'o1', 'f1', '10'), false);
  sqlite.exec("DELETE FROM loyalty_points WHERE friend_id='f2'; UPDATE shopify_orders SET friend_id='f2' WHERE shopify_order_id='o1'");
  assert.equal(await applyMatch(db, 'o1', 'f1', '10'), false);
  assert.equal(order('o1').friend_id, 'f2');
  assert.equal(await applyMatch(db, 'o2', 'f1', '10'), false);
});
