-- 076_broadcast_holdout.sql
-- 配信ごとの非配信対照群。増分（配信したから増えた分）を測るための基盤。
--
-- なぜ必要か:
--   配信→売上の帰属（クリック経由）だけでは「元から買う人」を除けない。
--   配信しなかった群と比べて初めて増分が言える。配信後に遡って対照群は作れないので、
--   送信の直前に抽選して、外れた人をここに残す。
--
-- 何を残さないか:
--   配信した群の一覧は messages_log に既にある。二重に持つと書き込み量が倍になり、
--   片方だけ欠けたときにどちらが正か分からなくなる。したがって外した人だけを残す。
--
-- 運用上の注意:
--   - 全員配信 (target_type='all') は LINE の一括配信APIで宛先を選べないため対照群を作れない。
--   - ポイント失効案内・注文/配送・規約変更など、届かないと顧客が不利益を被る通知では使わない
--     （holdout_pct の既定は 0。明示的に設定した配信だけが対象）。

ALTER TABLE broadcasts ADD COLUMN holdout_pct INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broadcasts ADD COLUMN holdout_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS broadcast_holdouts (
  broadcast_id  TEXT NOT NULL,
  friend_id     TEXT NOT NULL,
  line_user_id  TEXT,
  -- 抽選時のハッシュ値(0-99)。同じ配信IDと友だちIDから再計算できるが、監査用に残す
  bucket        INTEGER NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  PRIMARY KEY (broadcast_id, friend_id)
);

CREATE INDEX IF NOT EXISTS idx_broadcast_holdouts_friend
  ON broadcast_holdouts (friend_id, broadcast_id);
