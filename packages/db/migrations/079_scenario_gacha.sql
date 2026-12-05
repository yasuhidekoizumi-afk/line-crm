-- 079_scenario_gacha.sql
-- シナリオのガチャ・抽選ノード。
--
-- 設計:
--   scenario_steps は message_type に CHECK 制約があり、テーブル再作成なしに
--   新しい種別を足せない。そこで「メッセージ種別」ではなく「ステップの種類」を
--   別カラム（step_kind）で持つ。ALTER ADD COLUMN だけで済み、既存行は 'message'。
--
--   抽選結果は prize 行として別テーブルに置く。当選ごとに
--   - 送るメッセージ
--   - 付与するタグ（任意）
--   - 次に進むステップ（任意。未指定なら通常の次のステップ）
--   を持つ。分岐は「次のステップ順序」で表現する（既存の next_step_on_false と同じ考え方）。

ALTER TABLE scenario_steps ADD COLUMN step_kind TEXT NOT NULL DEFAULT 'message';

CREATE TABLE IF NOT EXISTS scenario_gacha_prizes (
  id              TEXT PRIMARY KEY,
  step_id         TEXT NOT NULL REFERENCES scenario_steps (id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  -- 当選確率の重み。合計に対する相対値（例: 1 / 9 / 90 で 1% / 9% / 90%）
  weight          INTEGER NOT NULL DEFAULT 1,
  tag_id          TEXT,
  message_type    TEXT NOT NULL DEFAULT 'text',
  message_content TEXT NOT NULL,
  -- 当選後に再開するステップの step_order。NULL なら通常の次ステップ
  next_step_order INTEGER,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (step_id, name)
);

CREATE INDEX IF NOT EXISTS idx_scenario_gacha_prizes_step
  ON scenario_gacha_prizes (step_id);

-- 抽選履歴（誰が何を引いたか）。当選内訳の集計と、確率の実測に使う。
CREATE TABLE IF NOT EXISTS scenario_gacha_draws (
  id          TEXT PRIMARY KEY,
  step_id     TEXT NOT NULL,
  prize_id    TEXT NOT NULL,
  prize_name  TEXT NOT NULL,
  friend_id   TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

CREATE INDEX IF NOT EXISTS idx_scenario_gacha_draws_step
  ON scenario_gacha_draws (step_id, created_at);

CREATE INDEX IF NOT EXISTS idx_scenario_gacha_draws_friend
  ON scenario_gacha_draws (friend_id);
