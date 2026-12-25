import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
// Production bundles TS sources referenced with .js; Node's direct TS test runner
// needs this exact source mapping (never map dependencies from node_modules).
const hook = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === './shopify-identity.js' && context.parentURL?.endsWith('/shopify-matching.ts')
    ? './shopify-identity.ts' : specifier, context);
} });
const { matchShopifyOrderToFriend, applyMatch, batchMatchAll } = await import('../src/services/shopify-matching.ts');
hook.deregister();

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE friends(id TEXT PRIMARY KEY, display_name TEXT, line_user_id TEXT, line_account_id TEXT);
    CREATE TABLE customers(customer_id TEXT, shopify_customer_id_jp TEXT, shopify_customer_id_us TEXT, line_user_id TEXT);
    CREATE TABLE customer_links(line_friend_id TEXT, shopify_customer_id TEXT);
    CREATE TABLE loyalty_points(friend_id TEXT, shopify_customer_id TEXT);
    CREATE TABLE shopify_orders(shopify_order_id TEXT PRIMARY KEY, shopify_customer_id TEXT,
      customer_name TEXT, email TEXT, phone TEXT, friend_id TEXT, cancelled_at TEXT, processed_at TEXT);
    INSERT INTO friends VALUES ('f1','同姓同名','U00000000000000000000000000000001','a'), ('f2','同姓同名','U00000000000000000000000000000002','b');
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


test('同一IDの未割当Shopify仮登録と実LINEが共存しても注文の参照先を維持する', async () => {
  const { db, sqlite, order } = fixture();
  sqlite.exec("INSERT INTO friends VALUES ('v','Shopify','shopify:10',NULL); INSERT INTO loyalty_points VALUES ('v','10')");
  assert.equal((await matchShopifyOrderToFriend(db, order('o1'))).id, 'f1');
  assert.equal(await applyMatch(db, 'o1', 'v', '10'), false);
  assert.equal((await batchMatchAll(db, { limit: 1 })).matched,1);
  assert.equal(order('o1').friend_id, 'f1');
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM loyalty_points').get().n, 2);
});
test('異なる仮登録ID・別LINE候補・別顧客候補は自動紐付けしない', async () => {
  const { db, sqlite, order } = fixture();
  sqlite.exec("INSERT INTO friends VALUES ('v','Shopify','shopify:99',NULL); INSERT INTO loyalty_points VALUES ('v','10')");
  assert.equal(await matchShopifyOrderToFriend(db, order('o1')), null);
  assert.equal(await applyMatch(db, 'o1', 'f1', '10'), false);
  sqlite.exec("UPDATE friends SET line_user_id='shopify:10' WHERE id='v'; INSERT INTO customer_links VALUES ('f2','10')");
  assert.equal(await matchShopifyOrderToFriend(db, order('o1')), null);
  assert.equal(await applyMatch(db, 'o1', 'f1', '10'), false);
  sqlite.exec("DELETE FROM customer_links WHERE shopify_customer_id='10'; INSERT INTO customers VALUES ('c1','10',NULL,NULL),('c2',NULL,'10',NULL)");
  assert.equal(await matchShopifyOrderToFriend(db, order('o1')), null);
});
