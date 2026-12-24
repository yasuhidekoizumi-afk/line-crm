import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hasVerifiedMarketingConsent } from '../src/services/marketing-consent.ts';
function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE email_contacts(shopify_customer_id TEXT PRIMARY KEY,email TEXT,email_state TEXT);
    INSERT INTO email_contacts VALUES ('1','person@example.test','SUBSCRIBED'),('2','other@example.test','UNSUBSCRIBED');`);
  const db = { prepare(query) { return { bind(...values) { return { async first() {
    return sql.prepare(query).get(...values) ?? null;
  } }; } }; } };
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
  sql.exec("INSERT INTO email_contacts VALUES ('3','person@example.test','UNSUBSCRIBED')");
  assert.equal(await hasVerifiedMarketingConsent(db, customer), false);
  sql.exec("DELETE FROM email_contacts WHERE shopify_customer_id='3'; UPDATE email_contacts SET email_state=NULL WHERE shopify_customer_id='1'");
  assert.equal(await hasVerifiedMarketingConsent(db, customer), false);
});
