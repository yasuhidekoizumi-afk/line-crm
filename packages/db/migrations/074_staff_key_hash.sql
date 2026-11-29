-- ============================================================
-- 074: スタッフ認証キーのハッシュ化（平文保存の廃止）
-- ============================================================
-- 背景:
--   api_key を平文で保持し WHERE api_key = ? で照合していたため、D1が
--   一度でも読まれると全スタッフのキーが即座に使えた。有効期限も最終使用
--   記録も無く、棚卸しが不可能だった。
--
-- 方針:
--   - 平文 api_key 列はスキーマ制約（NOT NULL UNIQUE）の都合で残すが、
--     値は 'revoked:<id>' に置き換える（実キーは保存しない）。
--   - 照合は api_key_hash（SHA-256 hex）で行う。
--   - 表示用に key_prefix / key_suffix のみ保持する（打ち切り4桁）。
--   - 既存キーは別スクリプトでハッシュを埋めてから api_key を潰す。
--     （scripts/backfill-staff-key-hash.mjs）
--
-- ロールバック: 追加カラムを落とすだけ。ただし平文は復元できないため、
--   実行前に wrangler d1 export でバックアップを取ること。
-- ============================================================

ALTER TABLE staff_members ADD COLUMN api_key_hash TEXT;
ALTER TABLE staff_members ADD COLUMN key_prefix TEXT;
ALTER TABLE staff_members ADD COLUMN key_suffix TEXT;
ALTER TABLE staff_members ADD COLUMN last_used_at TEXT;
ALTER TABLE staff_members ADD COLUMN key_expires_at TEXT;

-- ハッシュは一意。NULL は UNIQUE 制約の対象外（SQLite）なので移行途中でも壊れない。
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_members_api_key_hash
  ON staff_members(api_key_hash);

CREATE INDEX IF NOT EXISTS idx_staff_members_last_used_at
  ON staff_members(last_used_at);
