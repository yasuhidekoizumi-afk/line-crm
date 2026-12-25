import { jstNow } from './utils.js';
// リマインダ配信クエリヘルパー

export interface ReminderRow {
  id: string;
  name: string;
  description: string | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface ReminderStepRow {
  id: string;
  reminder_id: string;
  offset_minutes: number;
  message_type: string;
  message_content: string;
  created_at: string;
}

export interface FriendReminderRow {
  id: string;
  friend_id: string;
  reminder_id: string;
  target_date: string;
  status: string;
  metadata: string | null;
  created_at: string;
  updated_at: string;
}

// --- リマインダCRUD ---

export async function getReminders(db: D1Database): Promise<ReminderRow[]> {
  const result = await db.prepare(`SELECT * FROM reminders ORDER BY created_at DESC`).all<ReminderRow>();
  return result.results;
}

export async function getReminderById(db: D1Database, id: string): Promise<ReminderRow | null> {
  return db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(id).first<ReminderRow>();
}

export async function createReminder(
  db: D1Database,
  input: { name: string; description?: string },
): Promise<ReminderRow> {
  const id = crypto.randomUUID();
  const now = jstNow();
  await db.prepare(`INSERT INTO reminders (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, input.name, input.description ?? null, now, now).run();
  return (await getReminderById(db, id))!;
}

export async function updateReminder(
  db: D1Database,
  id: string,
  updates: Partial<{ name: string; description: string; isActive: boolean }>,
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (updates.name !== undefined) { sets.push('name = ?'); values.push(updates.name); }
  if (updates.description !== undefined) { sets.push('description = ?'); values.push(updates.description); }
  if (updates.isActive !== undefined) { sets.push('is_active = ?'); values.push(updates.isActive ? 1 : 0); }
  if (sets.length === 0) return;
  sets.push('updated_at = ?');
  values.push(jstNow());
  values.push(id);
  await db.prepare(`UPDATE reminders SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function deleteReminder(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM reminders WHERE id = ?`).bind(id).run();
}

// --- リマインダステップ ---

export async function getReminderSteps(db: D1Database, reminderId: string): Promise<ReminderStepRow[]> {
  const result = await db.prepare(`SELECT * FROM reminder_steps WHERE reminder_id = ? ORDER BY offset_minutes ASC`)
    .bind(reminderId).all<ReminderStepRow>();
  return result.results;
}

export async function createReminderStep(
  db: D1Database,
  input: { reminderId: string; offsetMinutes: number; messageType: string; messageContent: string },
): Promise<ReminderStepRow> {
  const id = crypto.randomUUID();
  const now = jstNow();
  await db.prepare(`INSERT INTO reminder_steps (id, reminder_id, offset_minutes, message_type, message_content, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, input.reminderId, input.offsetMinutes, input.messageType, input.messageContent, now).run();
  return (await db.prepare(`SELECT * FROM reminder_steps WHERE id = ?`).bind(id).first<ReminderStepRow>())!;
}

export async function deleteReminderStep(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM reminder_steps WHERE id = ?`).bind(id).run();
}

// --- 友だちリマインダ ---

export async function enrollFriendInReminder(
  db: D1Database,
  input: { friendId: string; reminderId: string; targetDate: string; metadata?: string | null },
): Promise<FriendReminderRow> {
  const id = crypto.randomUUID();
  const now = jstNow();
  await db.prepare(`INSERT INTO friend_reminders (id, friend_id, reminder_id, target_date, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, input.friendId, input.reminderId, input.targetDate, input.metadata ?? null, now, now).run();
  return (await db.prepare(`SELECT * FROM friend_reminders WHERE id = ?`).bind(id).first<FriendReminderRow>())!;
}

export async function getReminderEnrollStats(db: D1Database, reminderId: string): Promise<{ status: string; count: number }[]> {
  const result = await db
    .prepare(`SELECT effective_status AS status, COUNT(*) as count FROM (
      SELECT CASE WHEN h.friend_reminder_id IS NOT NULL AND h.operator_cancelled = 0
        AND fr.status = 'cancelled' AND fr.updated_at = h.claimed_at THEN 'held' ELSE fr.status END AS effective_status
      FROM friend_reminders fr LEFT JOIN friend_reminder_delivery_holds h ON h.friend_reminder_id = fr.id
      WHERE fr.reminder_id = ?
    ) GROUP BY effective_status`)
    .bind(reminderId)
    .all<{ status: string; count: number }>();
  return result.results;
}

export async function getFriendReminders(db: D1Database, friendId: string): Promise<FriendReminderRow[]> {
  const result = await db.prepare(`SELECT fr.id, fr.friend_id, fr.reminder_id, fr.target_date, fr.metadata, fr.created_at, fr.updated_at,
    CASE WHEN h.friend_reminder_id IS NOT NULL AND h.operator_cancelled = 0
      AND fr.status = 'cancelled' AND fr.updated_at = h.claimed_at THEN 'held' ELSE fr.status END AS status
    FROM friend_reminders fr LEFT JOIN friend_reminder_delivery_holds h ON h.friend_reminder_id = fr.id
    WHERE fr.friend_id = ? ORDER BY fr.target_date ASC`)
    .bind(friendId).all<FriendReminderRow>();
  return result.results;
}

export async function cancelFriendReminder(db: D1Database, id: string): Promise<void> {
  await ensureReminderDeliveryClaims(db);
  await db.batch([
    db.prepare(`UPDATE friend_reminder_delivery_holds SET operator_cancelled = 1 WHERE friend_reminder_id = ?`).bind(id),
    db.prepare(`UPDATE friend_reminders SET status = 'cancelled', updated_at = ? WHERE id = ?`).bind(jstNow(), id),
  ]);
}

/** リマインダ配信処理用: 配信が必要な友だちリマインダを取得 */
export async function getDueReminderDeliveries(db: D1Database, now: string, lineAccountId: string | null): Promise<Array<FriendReminderRow & { steps: ReminderStepRow[] }>> {
  // activeなリマインダ登録を取得
  const activeReminders = await db
    .prepare(`SELECT fr.* FROM friend_reminders fr
              INNER JOIN reminders r ON r.id = fr.reminder_id
              INNER JOIN friends f ON f.id = fr.friend_id
              WHERE fr.status = 'active' AND r.is_active = 1
                AND f.line_account_id IS ? AND r.line_account_id IS ?`)
    .bind(lineAccountId, lineAccountId)
    .all<FriendReminderRow>();

  const results: Array<FriendReminderRow & { steps: ReminderStepRow[] }> = [];
  for (const fr of activeReminders.results) {
    const steps = await getReminderSteps(db, fr.reminder_id);
    // 配信済みステップを取得
    const delivered = await db
      .prepare(`SELECT reminder_step_id FROM friend_reminder_deliveries WHERE friend_reminder_id = ?\n        UNION SELECT reminder_step_id FROM friend_reminder_delivery_claims WHERE friend_reminder_id = ?`)
      .bind(fr.id, fr.id)
      .all<{ reminder_step_id: string }>();
    const deliveredIds = new Set(delivered.results.map((d) => d.reminder_step_id));

    // 未配信で配信時刻が到来しているステップをフィルタ
    const dueSteps = steps.filter((step) => {
      if (deliveredIds.has(step.id)) return false;
      const targetTime = new Date(fr.target_date).getTime() + step.offset_minutes * 60_000;
      return targetTime <= new Date(now).getTime();
    });

    if (dueSteps.length > 0) {
      results.push({ ...fr, steps: dueSteps });
    }
  }
  return results;
}

/** 配信の結果が不明な場合も自動再送しないための永続的なclaim。 */
export async function ensureReminderDeliveryClaims(db: D1Database): Promise<void> {
  await db.batch([db.prepare(`CREATE TABLE IF NOT EXISTS friend_reminder_delivery_claims (
    friend_reminder_id TEXT NOT NULL,
    reminder_step_id TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    PRIMARY KEY (friend_reminder_id, reminder_step_id)
  )`), db.prepare(`CREATE TABLE IF NOT EXISTS friend_reminder_delivery_holds (
    friend_reminder_id TEXT PRIMARY KEY,
    reminder_step_id TEXT NOT NULL,
    hold_id TEXT NOT NULL UNIQUE,
    claimed_at TEXT NOT NULL,
    operator_cancelled INTEGER NOT NULL DEFAULT 0
  )`)]);
}

export async function claimReminderStepDelivery(
  db: D1Database,
  friendReminderId: string,
  reminderStepId: string,
  lineAccountId: string | null,
): Promise<boolean> {
  const holdId = crypto.randomUUID();
  const claimedAt = jstNow();
  // The previous Worker only selects status='active'. Quarantine the enrolment
  // using its existing CHECK-compatible cancelled value, and keep the actual
  // review state separately. No manufactured delivery record is written.
  // Claim and quarantine are atomic: an interrupted send is invisible to old cron.
  const results = await db.batch([db.prepare(
    `INSERT OR IGNORE INTO friend_reminder_delivery_holds
         (friend_reminder_id, reminder_step_id, hold_id, claimed_at)
       SELECT fr.id, rs.id, ?, ? FROM friend_reminders fr
         JOIN reminders r ON r.id = fr.reminder_id
         JOIN reminder_steps rs ON rs.reminder_id = r.id
         JOIN friends f ON f.id = fr.friend_id
       WHERE fr.id = ? AND rs.id = ? AND fr.status = 'active' AND r.is_active = 1
         AND f.is_following = 1 AND f.line_account_id IS ? AND r.line_account_id IS ?
         AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'line_broadcasts_paused' AND value = '1')
         AND NOT EXISTS (SELECT 1 FROM friend_reminder_deliveries d
           WHERE d.friend_reminder_id = fr.id AND d.reminder_step_id = rs.id)
         AND NOT EXISTS (SELECT 1 FROM friend_reminder_delivery_claims cl
           WHERE cl.friend_reminder_id = fr.id AND cl.reminder_step_id = rs.id)`,
  ).bind(holdId, claimedAt, friendReminderId, reminderStepId, lineAccountId, lineAccountId),
    db.prepare(`INSERT OR IGNORE INTO friend_reminder_delivery_claims
        (friend_reminder_id, reminder_step_id, claimed_at)
      SELECT friend_reminder_id, reminder_step_id, claimed_at FROM friend_reminder_delivery_holds
      WHERE friend_reminder_id = ? AND hold_id = ?`).bind(friendReminderId, holdId),
    db.prepare(`UPDATE friend_reminders SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND status = 'active' AND EXISTS (
        SELECT 1 FROM friend_reminder_delivery_holds WHERE friend_reminder_id = ? AND hold_id = ?
      )`).bind(claimedAt, friendReminderId, friendReminderId, holdId),
  ]);
  return results.every(result => (result.meta?.changes ?? 0) === 1);
}

/** 配信済みを記録 */
export async function markReminderStepDelivered(db: D1Database, friendReminderId: string, reminderStepId: string): Promise<void> {
  const id = crypto.randomUUID();
  // Only acknowledge the exact held step. Restore the enrolment after confirmed
  // delivery, unless a human cancelled it while the external request was running.
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO friend_reminder_deliveries (id, friend_reminder_id, reminder_step_id)
      SELECT ?, friend_reminder_id, reminder_step_id FROM friend_reminder_delivery_holds
      WHERE friend_reminder_id = ? AND reminder_step_id = ?`).bind(id, friendReminderId, reminderStepId),
    db.prepare(`UPDATE friend_reminders SET status = 'active', updated_at = ?
      WHERE id = ? AND status = 'cancelled' AND EXISTS (
        SELECT 1 FROM friend_reminder_delivery_holds h JOIN friend_reminder_deliveries d
          ON d.friend_reminder_id = h.friend_reminder_id AND d.reminder_step_id = h.reminder_step_id
        WHERE h.friend_reminder_id = friend_reminders.id AND h.reminder_step_id = ?
          AND h.operator_cancelled = 0 AND h.claimed_at = friend_reminders.updated_at
      )`).bind(jstNow(), friendReminderId, reminderStepId),
    db.prepare(`DELETE FROM friend_reminder_delivery_holds WHERE friend_reminder_id = ? AND reminder_step_id = ?
      AND EXISTS (SELECT 1 FROM friend_reminder_deliveries d
        WHERE d.friend_reminder_id = ? AND d.reminder_step_id = ?)`).bind(friendReminderId, reminderStepId, friendReminderId, reminderStepId),
  ]);
}

/** 全ステップ配信済みならcompletedにする */
export async function completeReminderIfDone(db: D1Database, friendReminderId: string, reminderId: string): Promise<void> {
  const totalSteps = await db.prepare(`SELECT COUNT(*) as count FROM reminder_steps WHERE reminder_id = ?`)
    .bind(reminderId).first<{ count: number }>();
  const deliveredSteps = await db.prepare(`SELECT COUNT(*) as count FROM friend_reminder_deliveries WHERE friend_reminder_id = ?`)
    .bind(friendReminderId).first<{ count: number }>();

  if (totalSteps && deliveredSteps && deliveredSteps.count >= totalSteps.count) {
    await db.prepare(`UPDATE friend_reminders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'active'`)
      .bind(jstNow(), friendReminderId).run();
  }
}
