/**
 * 保持期間バッチ（075_auth_audit_and_retention.sql）。
 *
 * 方針: 「統計は残す・PIIは消す」。
 *   - 友だち解除（ブロック・退会）から既定365日を過ぎた行は、表示名・
 *     プロフィール画像・ステータスメッセージ・会話本文・チャットメモを消す。
 *   - friend_id / line_user_id / タグ / スコア / ポイント残高は残す。
 *     （再友だち追加時の重複抑止、ポイント残高の整合、KPI集計に必要）
 *   - `customers` は Shopify 由来の購買記録であり、会社法・税法の帳簿保存
 *     （7年）の対象。ここでは消さない。消すなら会計側と同時に決める。
 *
 * 実行は daily cron から呼ばれる。dryRun で件数だけ確認できる。
 */

export interface RetentionEnv {
  DB: D1Database;
  FRIEND_PII_RETENTION_DAYS?: string;
}

export interface RetentionSummary {
  job: 'friend_pii';
  dryRun: boolean;
  cutoffDate: string;
  targetCount: number;
  affected: number;
}

const BATCH = 400;
const MAX_BATCHES = 100; // 1回のcronで最大40,000件まで（暴走防止）

function retentionDays(env: RetentionEnv): number {
  const raw = Number(env.FRIEND_PII_RETENTION_DAYS ?? '365');
  if (!Number.isFinite(raw) || raw <= 0) return 365;
  return Math.floor(raw);
}

function cutoffIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * 解除から N 日を超えた友だちのPIIを匿名化する。
 * 冪等（何度流しても残りの対象だけが消える）。
 */
export async function runFriendRetention(
  env: RetentionEnv,
  opts: { dryRun?: boolean; days?: number } = {},
): Promise<RetentionSummary> {
  const db = env.DB;
  const dryRun = opts.dryRun ?? false;
  const days = opts.days ?? retentionDays(env);
  const cutoff = cutoffIso(days);

  const eligibleWhere = `
    is_following = 0
    AND COALESCE(unfollowed_at, created_at) < ?
    AND (
      display_name IS NOT NULL OR picture_url IS NOT NULL OR status_message IS NOT NULL
      OR id IN (SELECT friend_id FROM messages_log)
      OR id IN (SELECT friend_id FROM chats WHERE notes IS NOT NULL AND notes != '')
    )
  `;

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM friends WHERE ${eligibleWhere}`)
    .bind(cutoff)
    .first<{ n: number }>();
  const targetCount = countRow?.n ?? 0;

  let affected = 0;
  if (!dryRun && targetCount > 0) {
    for (let i = 0; i < MAX_BATCHES; i++) {
      const rows = await db
        .prepare(`SELECT id FROM friends WHERE ${eligibleWhere} LIMIT ?`)
        .bind(cutoff, BATCH)
        .all<{ id: string }>();
      const ids = rows.results.map((r) => r.id);
      if (ids.length === 0) break;

      const placeholders = ids.map(() => '?').join(',');

      // 1) プロフィールPII
      const updated = await db
        .prepare(
          `UPDATE friends
           SET display_name = NULL, picture_url = NULL, status_message = NULL
           WHERE id IN (${placeholders})`,
        )
        .bind(...ids)
        .run();
      affected += updated.meta?.changes ?? 0;

      // 2) 会話本文
      await db
        .prepare(`DELETE FROM messages_log WHERE friend_id IN (${placeholders})`)
        .bind(...ids)
        .run();

      // 3) スタッフが書いたメモ
      await db
        .prepare(`UPDATE chats SET notes = NULL WHERE friend_id IN (${placeholders})`)
        .bind(...ids)
        .run();

      if (ids.length < BATCH) break;
    }
  }

  await db
    .prepare(
      `INSERT INTO retention_runs (id, job, dry_run, target_count, affected, cutoff_date, note)
       VALUES (?, 'friend_pii', ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      dryRun ? 1 : 0,
      targetCount,
      affected,
      cutoff,
      dryRun ? 'dry-run' : null,
    )
    .run()
    .catch((error: unknown) => console.error('[retention] failed to record run:', error));

  return { job: 'friend_pii', dryRun, cutoffDate: cutoff, targetCount, affected };
}

/** 画面・API用: 対象件数だけを返す（書き込みなし） */
export async function previewFriendRetention(
  env: RetentionEnv,
  days?: number,
): Promise<{ days: number; cutoffDate: string; targetCount: number }> {
  const d = days ?? retentionDays(env);
  const cutoff = cutoffIso(d);
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM friends
     WHERE is_following = 0
       AND COALESCE(unfollowed_at, created_at) < ?
       AND (display_name IS NOT NULL OR picture_url IS NOT NULL OR status_message IS NOT NULL
            OR id IN (SELECT friend_id FROM messages_log))`,
  )
    .bind(cutoff)
    .first<{ n: number }>();
  return { days: d, cutoffDate: cutoff, targetCount: row?.n ?? 0 };
}
