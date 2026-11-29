-- ============================================================
-- 075: 認証監査ログ / 保持バッチの実行記録
-- ============================================================
-- 背景:
--   2026-11時点でAPIのアクセスログ・認証ログが一切存在せず、顧客向け
--   ポイントAPIの本人確認が fail-open だった期間に悪用があったかを
--   検証できなかった。以後は「拒否されたリクエスト」だけを残す。
--
-- 設計:
--   - 成功は残さない（量が膨らむ）。staff の成功は last_used_at で代替。
--   - 失敗・拒否・特権キー利用のみ記録する。
--   - PIIは入れない（IPは国コードのみ、UAはハッシュ）。
-- ============================================================

CREATE TABLE IF NOT EXISTS auth_audit_log (
  id           TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  kind         TEXT NOT NULL,   -- staff_key | staff_key_legacy | env_key | customer_sig | liff_link
  outcome      TEXT NOT NULL,   -- deny | allow_privileged | legacy_upgrade | missing_secret
  subject      TEXT,            -- staff_id / shopify_customer_id（PII最小化のためIDのみ）
  path         TEXT NOT NULL,
  method       TEXT NOT NULL,
  country      TEXT,            -- request.cf.country
  ua_hash      TEXT             -- User-Agent のSHA-256先頭16桁
);

CREATE INDEX IF NOT EXISTS idx_auth_audit_log_created_at
  ON auth_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_log_kind_created_at
  ON auth_audit_log(kind, created_at DESC);

-- 保持バッチの実行記録（何件消したかを後から説明できるようにする）
CREATE TABLE IF NOT EXISTS retention_runs (
  id           TEXT PRIMARY KEY,
  job          TEXT NOT NULL,   -- friend_pii | message_log
  executed_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  dry_run      INTEGER NOT NULL DEFAULT 0,
  target_count INTEGER NOT NULL DEFAULT 0,
  affected     INTEGER NOT NULL DEFAULT 0,
  cutoff_date  TEXT,
  note         TEXT
);

CREATE INDEX IF NOT EXISTS idx_retention_runs_job_executed_at
  ON retention_runs(job, executed_at DESC);
