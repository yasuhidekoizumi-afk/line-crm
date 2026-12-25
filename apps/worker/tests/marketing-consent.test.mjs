import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { syncEmailContacts } from '../src/services/email-audience.ts';
import { hasVerifiedMarketingConsent } from '../src/services/marketing-consent.ts';
function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE email_contacts(shopify_customer_id TEXT PRIMARY KEY,email TEXT,email_state TEXT, orders_count INTEGER,shopify_updated_at TEXT,synced_at TEXT);
    CREATE TABLE email_sync_state(id INTEGER PRIMARY KEY,cursor TEXT,completed INTEGER,synced_rows INTEGER,updated_at TEXT);
    INSERT INTO email_sync_state VALUES (1,NULL,1,0,NULL);
    INSERT INTO email_contacts VALUES ('1','person@example.test','SUBSCRIBED',0,NULL,strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours')),('2','other@example.test','UNSUBSCRIBED',0,NULL,strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'));`);
  const db = { prepare(query) {
    const bound = values => ({ async first(){return sql.prepare(query).get(...values)??null;}, async run(){return {meta:{changes:Number(sql.prepare(query).run(...values).changes)}};} });
    return {...bound([]),bind:(...values)=>bound(values)};
  }, async batch(statements){return Promise.all(statements.map(s=>s.run()));} };
  return { sql, db };
}
const customer = { shopify_customer_id_jp: '1', email: 'Person@example.test', region: 'JP' };
test('旧購読フラグだけでは許可しない、同意・顧客ID・メール・店舗が一致すること', async () => {
  const { db } = fixture();
  assert.equal(await hasVerifiedMarketingConsent(db, customer), true);
  assert.equal(await hasVerifiedMarketingConsent(db, { ...customer, email: 'wrong@example.test' }), false);
  assert.equal(await hasVerifiedMarketingConsent(db, { ...customer, shopify_customer_id_jp: '999', subscribed_email: 1 }), false);
  assert.equal(await hasVerifiedMarketingConsent(db, { shopify_customer_id_jp: '2', email: 'other@example.test', region: 'JP' }), false);
  assert.equal(await hasVerifiedMarketingConsent(db, { ...customer, region: 'US' }), false);
});
test('配信直前の同意撤回、矛盾した同一メールを除外', async () => {
  const { db, sql } = fixture();
  sql.exec("INSERT INTO email_contacts VALUES ('3','person@example.test','UNSUBSCRIBED',0,NULL,strftime('%Y-%m-%dT%H:%M:%f','now','+9 hours'))");
  assert.equal(await hasVerifiedMarketingConsent(db, customer), false);
  sql.exec("DELETE FROM email_contacts WHERE shopify_customer_id='3'; UPDATE email_contacts SET email_state=NULL WHERE shopify_customer_id='1'");
  assert.equal(await hasVerifiedMarketingConsent(db, customer), false);
});

test('同意同期間の未完了・24時間超の台帳は送信不可', async ()=>{
  const {db,sql}=fixture();
  sql.exec("UPDATE email_sync_state SET completed=0 WHERE id=1");
  assert.equal(await hasVerifiedMarketingConsent(db,customer),false);
  sql.exec("UPDATE email_sync_state SET completed=1 WHERE id=1; UPDATE email_contacts SET synced_at='2000-01-01T00:00:00.000' WHERE shopify_customer_id='1'");
  assert.equal(await hasVerifiedMarketingConsent(db,customer),false);
});
test('現在のShopifyフィールドで同意だけを同期し、エラー時は未完了にする',async t=>{
  const {db,sql}=fixture();
  const orig=globalThis.fetch;
  t.after(()=>{globalThis.fetch=orig});
  globalThis.fetch=async (_url,opts)=>{
    const {query}=JSON.parse(opts.body);
    assert.match(query,/defaultEmailAddress\s*\{ emailAddress marketingState \}/);
    assert.match(query,/numberOfOrders/);
    assert.doesNotMatch(query,/\bordersCount\b|emailMarketingConsent/);
    assert.equal(sql.prepare('SELECT completed FROM email_sync_state WHERE id=1').get().completed,0);
    return new Response(JSON.stringify({data:{customers:{pageInfo:{hasNextPage:false,endCursor:null},edges:[{node:{id:'gid://shopify/Customer/1',defaultEmailAddress:{emailAddress:'person@example.test',marketingState:'SUBSCRIBED'},numberOfOrders:'3',updatedAt:null}},{node:{id:'gid://shopify/Customer/2',defaultEmailAddress:null,numberOfOrders:'7',updatedAt:null}}]}}}));
  };
  const result=await syncEmailContacts(db,{shopDomain:'synthetic.example.test',token:'synthetic'});
  assert.equal(result.completed,true);
  assert.equal(await hasVerifiedMarketingConsent(db,customer),true);
  assert.equal(sql.prepare("SELECT orders_count n FROM email_contacts WHERE shopify_customer_id='1'").get().n,3);
  assert.equal(sql.prepare("SELECT email_state s FROM email_contacts WHERE shopify_customer_id='2'").get().s,null);
  globalThis.fetch=async ()=>new Response(JSON.stringify({errors:[{message:'synthetic failure'}]}));
  assert.equal((await syncEmailContacts(db,{shopDomain:'synthetic.example.test',token:'synthetic'})).completed,false);
  assert.equal(await hasVerifiedMarketingConsent(db,customer),false);
});
