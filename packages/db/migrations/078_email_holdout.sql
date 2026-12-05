-- 078_email_holdout.sql
-- メール配信の対照群（増分測定）。LINE側（076）と同じ考え方をメールに適用する。
--
-- なぜ両群を残すか:
--   メールは1回の送信が最大500通程度で、LINEのように数万行にならない。
--   送った群・外した群の両方を残すと、購入率の比較が1本のSQLで済む。
--   （LINE側は書き込み量を抑えるため外した群だけを残し、送信群は messages_log を使う）

CREATE TABLE IF NOT EXISTS email_send_recipients (
  send_id     TEXT NOT NULL,
  friend_id   TEXT NOT NULL,
  email       TEXT NOT NULL,
  -- send: 送った / holdout: 意図的に送らなかった
  grp         TEXT NOT NULL CHECK (grp IN ('send', 'holdout')),
  bucket      INTEGER NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  PRIMARY KEY (send_id, friend_id)
);

CREATE INDEX IF NOT EXISTS idx_email_send_recipients_grp
  ON email_send_recipients (send_id, grp);

CREATE INDEX IF NOT EXISTS idx_email_send_recipients_friend
  ON email_send_recipients (friend_id, send_id);
