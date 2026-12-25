import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { resolveLinkedIds } from '../src/services/shopify-identity.ts';
test('注文取り込みは同一IDの一意なリンクだけを利用し、矛盾は未確定にする', async ()=>{
  const sql=new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE customers(customer_id TEXT,shopify_customer_id_jp TEXT,shopify_customer_id_us TEXT,line_user_id TEXT,email TEXT);
    CREATE TABLE friends(id TEXT,line_user_id TEXT,line_account_id TEXT);
    CREATE TABLE loyalty_points(friend_id TEXT,shopify_customer_id TEXT);
    CREATE TABLE customer_links(line_friend_id TEXT,shopify_customer_id TEXT);
    INSERT INTO customers VALUES ('c1','10',NULL,'U1','x@example.test'), ('c2','20',NULL,'U2','x@example.test');
    INSERT INTO friends VALUES ('f1','U1','a'),('f2','U2','b');
    INSERT INTO loyalty_points VALUES ('f1','10');`);
  const db={prepare(query){return {bind(value){return {async all(){return {results:sql.prepare(query).all({'?1':value})}}}}}}};
  assert.deepEqual(await resolveLinkedIds(db,'10'),{customer_id:'c1',friend_id:'f1'});
  assert.deepEqual(await resolveLinkedIds(db,null),{customer_id:null,friend_id:null});
  sql.exec("INSERT INTO customer_links VALUES ('f2','10')");
  assert.deepEqual(await resolveLinkedIds(db,'10'),{customer_id:'c1',friend_id:null});
});


test('注文取り込みは明確なShopify仮登録の共存を許容するが第三候補は拒否する', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE customers(customer_id TEXT,shopify_customer_id_jp TEXT,shopify_customer_id_us TEXT,line_user_id TEXT,email TEXT);
    CREATE TABLE friends(id TEXT,line_user_id TEXT,line_account_id TEXT);
    CREATE TABLE loyalty_points(friend_id TEXT,shopify_customer_id TEXT);
    CREATE TABLE customer_links(line_friend_id TEXT,shopify_customer_id TEXT);
    INSERT INTO customers VALUES ('c1','10',NULL,'U00000000000000000000000000000001','x@example.test');
    INSERT INTO friends VALUES ('f1','U00000000000000000000000000000001','a'),('v','shopify:10',NULL),('f2','U00000000000000000000000000000002','b');
    INSERT INTO loyalty_points VALUES ('f1','10'),('v','10');`);
  const db={prepare(query){return {bind(value){return {async all(){return {results:sql.prepare(query).all({'?1':value})}}}}}}};
  assert.deepEqual(await resolveLinkedIds(db,'10'),{customer_id:'c1',friend_id:'f1'});
  sql.exec("UPDATE friends SET line_user_id='shopify:99' WHERE id='v'");
  assert.deepEqual(await resolveLinkedIds(db,'10'),{customer_id:'c1',friend_id:null});
  sql.exec("UPDATE friends SET line_user_id='shopify:10' WHERE id='v'; INSERT INTO customer_links VALUES ('f2','10')");
  assert.deepEqual(await resolveLinkedIds(db,'10'),{customer_id:'c1',friend_id:null});
});
