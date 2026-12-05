-- 077_email_contacts.sql
-- メール到達可能性の台帳（Shopifyのメール同意を正とする）。
--
-- なぜ必要か:
--   D1 の customers.subscribed_email は LINE 側のフラグが混ざっており、実際に
--   メールで届ける判断には使えない。Shopify の emailMarketingConsent を同期して
--   「届くアドレス」を別に持つ。送信可否はこのテーブルだけを見て決める。
--
-- 運用:
--   - 同期は Shopify Admin GraphQL のページング（250件/ページ）で行う。
--     1リクエストで全件は終わらないため、続きのカーソルを email_sync_state に残す。
--   - email_state が 'SUBSCRIBED' 以外のアドレスには送らない（同意なし・解除・REDACTED）。

CREATE TABLE IF NOT EXISTS email_contacts (
  shopify_customer_id TEXT PRIMARY KEY,
  email               TEXT,
  -- Shopify の emailMarketingConsent.marketingState
  -- SUBSCRIBED / NOT_SUBSCRIBED / UNSUBSCRIBED / PENDING / REDACTED / null
  email_state         TEXT,
  orders_count        INTEGER NOT NULL DEFAULT 0,
  shopify_updated_at  TEXT,
  synced_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

CREATE INDEX IF NOT EXISTS idx_email_contacts_state ON email_contacts (email_state);

CREATE TABLE IF NOT EXISTS email_sync_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  cursor      TEXT,
  -- 1周したら 0 に戻す。次回の同期は先頭から差分を取り直す
  completed   INTEGER NOT NULL DEFAULT 0,
  synced_rows INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

INSERT OR IGNORE INTO email_sync_state (id) VALUES (1);
