-- 080_broadcast_outcomes.sql
-- 配信ごとの成果スナップショット（7日分を1行に固定）。
--
-- なぜ固定するか:
--   「配信→購入」を期間横断で集計しようとすると messages_log（数万行）を跨ぐ結合になり、
--   本番D1で8秒かかった。画面を開くたびにそれを払うのは無駄なので、
--   配信から7日経った時点で1回だけ計算して1行に落とし、以後はその行を合計する。
--
--   7日を過ぎてから注文が入っても反映しない（測定窓を動かすと数字が後から変わるため）。

CREATE TABLE IF NOT EXISTS broadcast_outcomes (
  broadcast_id        TEXT PRIMARY KEY,
  sent_at             TEXT NOT NULL,
  -- 配信した人数（broadcasts.total_count）
  recipients          INTEGER NOT NULL DEFAULT 0,
  -- 識別できたクリック人数
  clickers            INTEGER NOT NULL DEFAULT 0,
  -- 配信対象者の7日以内の購入（オーガニック込み）
  buyers              INTEGER NOT NULL DEFAULT 0,
  revenue             INTEGER NOT NULL DEFAULT 0,
  -- 対照群。holdout_send は「送った群」の人数
  holdout_send        INTEGER NOT NULL DEFAULT 0,
  holdout_buyers      INTEGER NOT NULL DEFAULT 0,
  -- 増分売上（対照群との差）。対照群が無い配信は0
  incremental_revenue INTEGER NOT NULL DEFAULT 0,
  window_days         INTEGER NOT NULL DEFAULT 7,
  computed_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_broadcast_outcomes_sent
  ON broadcast_outcomes (sent_at);
