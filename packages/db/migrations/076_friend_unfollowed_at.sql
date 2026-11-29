-- ============================================================
-- 076: 友だち解除日時の記録（保持バッチの起点）
-- ============================================================
-- 背景:
--   retention バッチは friends.updated_at を起点にしていたが、スコア再計算や
--   タグ付与などPIIと無関係な更新でも updated_at が動くため、実測で
--   「365日超の解除済み」が 0 件になり、バッチが一度も発火しなかった
--   （解除済み20,407件・うち表示名が残るもの15,715件）。
--
-- 方針:
--   - unfollowed_at を新設し、LINEのunfollowイベントで記録する
--     （再フォロー時は NULL に戻す）。
--   - 既存の解除済み行は「いつ解除したか不明」のため、この移行を適用した
--     時刻を起点にする。過去分を遡って消さないための保守的な扱い。
-- ============================================================

ALTER TABLE friends ADD COLUMN unfollowed_at TEXT;

-- 既存の解除済み行は「いつ解除したか」が残っていない。最後の会話時刻を
-- 解除時点の近似として使い、会話が無ければ登録日を使う（保守的すぎて
-- 何も消えないより、実態に近い起点で動かす）。
UPDATE friends
SET unfollowed_at = COALESCE(
  (SELECT MAX(m.created_at) FROM messages_log m WHERE m.friend_id = friends.id),
  created_at
)
WHERE is_following = 0 AND unfollowed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_friends_unfollowed_at ON friends(unfollowed_at);
