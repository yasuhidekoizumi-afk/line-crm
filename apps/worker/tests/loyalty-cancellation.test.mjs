import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { reverseCancelledOrderPoints } from '../src/services/loyalty-cancellation.ts';
function fixture(balance=100) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE loyalty_points(friend_id TEXT PRIMARY KEY, balance INTEGER, limited_balance INTEGER, total_spent INTEGER, rank TEXT, updated_at TEXT);
    CREATE TABLE loyalty_transactions(id TEXT PRIMARY KEY,friend_id TEXT,type TEXT,points INTEGER,
      balance_after INTEGER,reason TEXT,order_id TEXT,created_at TEXT,source_tx_id TEXT,idempotency_key TEXT UNIQUE);
    INSERT INTO loyalty_points VALUES ('f',${balance},20,2000,'レギュラー',NULL);
    INSERT INTO loyalty_transactions VALUES ('award','f','award',50,120,'購入','order','2026-12-24',NULL,'orders-paid:order');`);
  const db = { prepare(query) {
    const bound = values => ({
      async first(){ return sql.prepare(query).get(...values) ?? null; },
      async all(){ return { results: sql.prepare(query).all(...values) }; },
      async run(){ return { meta: { changes: Number(sql.prepare(query).run(...values).changes) } }; },
      execute(){ return { meta: { changes: Number(sql.prepare(query).run(...values).changes) } }; },
    });
    return { ...bound([]), bind(...values){ return bound(values); } };
  }, async batch(statements) {
    sql.exec('BEGIN');
    try { const result = statements.map(s=>s.execute()); sql.exec('COMMIT'); return result; }
    catch (err) { sql.exec('ROLLBACK'); throw err; }
  } };
  return { sql,db, member:()=>sql.prepare("SELECT * FROM loyalty_points").get() };
}
test('同一取消を再処理しても一回だけ控除、ランク・累計金額・限定残高を維持', async () => {
  const { sql, db, member } = fixture();
  assert.equal((await reverseCancelledOrderPoints(db,'order')).status,'applied');
  assert.equal((await reverseCancelledOrderPoints(db,'order')).status,'already_refunded');
  assert.equal(member().balance,50);
  assert.equal(member().limited_balance,20);
  assert.equal(member().total_spent,2000);
  assert.equal(member().rank,'レギュラー');
  assert.equal(sql.prepare("SELECT balance_after FROM loyalty_transactions WHERE type='adjust'").get().balance_after,70);
});
test('残高不足は保留し、後から入ったポイントを自動で消費しない', async () => {
  const { sql, db, member } = fixture(20);
  assert.equal((await reverseCancelledOrderPoints(db,'order')).status,'requires_review');
  assert.equal(member().balance,20);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM loyalty_cancellation_reviews').get().n,1);
  sql.exec("UPDATE loyalty_points SET balance=100 WHERE friend_id='f'");
  assert.equal((await reverseCancelledOrderPoints(db,'order')).status,'requires_review');
  assert.equal(member().balance,100);
});
test('DB更新が失敗した場合に台帳だけが残らない', async () => {
  const { sql, db, member } = fixture();
  sql.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON loyalty_points BEGIN SELECT RAISE(ABORT,'test'); END;");
  await assert.rejects(reverseCancelledOrderPoints(db,'order'));
  assert.equal(member().balance,100);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM loyalty_transactions WHERE type='adjust'").get().n,0);
});
