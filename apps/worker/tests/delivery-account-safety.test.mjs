import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';

// TypeScriptのソースを直接テスト（本番のバンドラは.js参照を解決する）。
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === './utils.js' && context.parentURL?.includes('/packages/db/src/')) {
    return nextResolve('./utils.ts', context);
  }
  return nextResolve(specifier, context);
}});
const { getFriendScenariosDueForDelivery, claimFriendScenarioForDelivery, advanceFriendScenario } =
  await import('../../../packages/db/src/scenarios.ts');
const { getDueReminderDeliveries, ensureReminderDeliveryClaims, claimReminderStepDelivery, markReminderStepDelivered,
  getReminderEnrollStats, getFriendReminders, cancelFriendReminder, completeReminderIfDone } =
  await import('../../../packages/db/src/reminders.ts');

const past = '2026-12-24T00:00:00+09:00';
const now = '2026-12-25T00:00:00+09:00';
function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE friends(id TEXT PRIMARY KEY, line_account_id TEXT, is_following INTEGER);
    CREATE TABLE scenarios(id TEXT PRIMARY KEY,line_account_id TEXT,is_active INTEGER);
    CREATE TABLE friend_scenarios(id TEXT PRIMARY KEY,friend_id TEXT,scenario_id TEXT,status TEXT,
      next_delivery_at TEXT,updated_at TEXT,current_step_order INTEGER);
    CREATE TABLE reminders(id TEXT PRIMARY KEY,line_account_id TEXT,is_active INTEGER);
    CREATE TABLE friend_reminders(id TEXT PRIMARY KEY,friend_id TEXT,reminder_id TEXT,
      status TEXT CHECK(status IN ('active','completed','cancelled')),target_date TEXT,
      updated_at TEXT DEFAULT '${past}',created_at TEXT DEFAULT '${past}',metadata TEXT);
    CREATE TABLE reminder_steps(id TEXT PRIMARY KEY,reminder_id TEXT,offset_minutes INTEGER);
    CREATE TABLE friend_reminder_deliveries(id TEXT PRIMARY KEY,friend_reminder_id TEXT,reminder_step_id TEXT,
      UNIQUE(friend_reminder_id, reminder_step_id));
    CREATE TABLE system_flags(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO friends VALUES ('fa','a',1),('fb','b',1),('legacy',NULL,1);
    INSERT INTO scenarios VALUES ('sa','a',1),('sb','b',1),('off','a',0),('sl',NULL,1);
    INSERT INTO friend_scenarios VALUES
      ('good','fa','sa','active','${past}',NULL,0),('wrong','fb','sa','active','${past}',NULL,0),
      ('other','fb','sb','active','${past}',NULL,0),('disabled','fa','off','active','${past}',NULL,0),
      ('old','legacy','sl','active','${past}',NULL,0);
    INSERT INTO reminders VALUES ('ra','a',1),('rb','b',1),('rl',NULL,1);
    INSERT INTO reminder_steps VALUES ('step-a','ra',0),('step-b','rb',0),('step-l','rl',0);
    INSERT INTO friend_reminders(id,friend_id,reminder_id,status,target_date) VALUES ('ra1','fa','ra','active','${past}'),
      ('wrong-r','fb','ra','active','${past}'),('rb1','fb','rb','active','${past}'),
      ('rl1','legacy','rl','active','${past}');
  `);
  const db = { async batch(statements) {
    sql.exec('BEGIN');
    try { const results = statements.map(stmt => stmt.execute()); sql.exec('COMMIT'); return results; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  }, prepare(query) {
    function bound(values) {
      const stmt = sql.prepare(query);
      const execute = () => ({ meta: { changes: Number(stmt.run(...values).changes) } });
      return {
        async all(){ return { results: stmt.all(...values) }; },
        async first(){ return stmt.get(...values) ?? null; },
        execute,
        async run(){ return execute(); },
      };
    }
    return { ...bound([]), bind(...values){ return bound(values); } };
  } };
  return { db, sql };
}

test('ステップ配信はアカウントと有効なシナリオを厳密に照合する', async () => {
  const { db } = fixture();
  assert.deepEqual((await getFriendScenariosDueForDelivery(db,now,'a')).map(x=>x.id), ['good']);
  assert.deepEqual((await getFriendScenariosDueForDelivery(db,now,'b')).map(x=>x.id), ['other']);
  assert.deepEqual((await getFriendScenariosDueForDelivery(db,now,null)).map(x=>x.id), ['old']);
  assert.equal(await claimFriendScenarioForDelivery(db,'wrong',past,'a'),false);
  assert.equal(await claimFriendScenarioForDelivery(db,'disabled',past,'a'),false);
});

test('ステップのclaimは再取得できず、成功時だけ次を予約する', async () => {
  const { db, sql } = fixture();
  assert.equal(await claimFriendScenarioForDelivery(db,'good',past,'a'),true);
  assert.equal(await claimFriendScenarioForDelivery(db,'good',past,'a'),false);
  assert.equal(sql.prepare("SELECT status FROM friend_scenarios WHERE id='good'").get().status,'paused');
  assert.equal((await getFriendScenariosDueForDelivery(db,now,'a')).length,0);
  await advanceFriendScenario(db,'good',1,now);
  assert.equal(sql.prepare("SELECT status FROM friend_scenarios WHERE id='good'").get().status,'active');
});

test('リマインダもアカウント別の一回限りのclaim、緊急停止中は取得しない', async () => {
  const { db, sql } = fixture();
  await ensureReminderDeliveryClaims(db);
  assert.deepEqual((await getDueReminderDeliveries(db,now,'a')).map(x=>x.id),['ra1']);
  assert.deepEqual((await getDueReminderDeliveries(db,now,'b')).map(x=>x.id),['rb1']);
  assert.equal(await claimReminderStepDelivery(db,'wrong-r','step-a','a'),false);
  assert.equal(await claimReminderStepDelivery(db,'ra1','step-a','a'),true);
  assert.equal(await claimReminderStepDelivery(db,'ra1','step-a','a'),false);
  assert.equal((await getDueReminderDeliveries(db,now,'a')).length,0);
  assert.equal(sql.prepare("SELECT status FROM friend_reminders WHERE id='ra1'").get().status,'cancelled');
  assert.equal((await getFriendReminders(db,'fa')).find(x=>x.id==='ra1').status,'held');
  assert.deepEqual((await getReminderEnrollStats(db,'ra')).map(x=>[x.status,x.count]),[['active',1],['held',1]]);
  // The exact previous Worker filters active enrollments, not the new claim table.
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM friend_reminders fr INNER JOIN reminders r ON r.id = fr.reminder_id WHERE fr.status = 'active' AND r.is_active = 1 AND fr.id = ?").get('ra1').n,0);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM friend_reminder_deliveries WHERE friend_reminder_id = ?").get('ra1').n,0);
  await markReminderStepDelivered(db,'ra1','step-a');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM friend_reminder_deliveries').get().n,1);
  assert.equal(sql.prepare("SELECT status FROM friend_reminders WHERE id='ra1'").get().status,'active');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM friend_reminder_delivery_holds WHERE friend_reminder_id=?").get('ra1').n,0);
  await completeReminderIfDone(db,'ra1','ra');
  assert.equal(sql.prepare("SELECT status FROM friend_reminders WHERE id='ra1'").get().status,'completed');
  sql.exec("INSERT INTO system_flags VALUES ('line_broadcasts_paused','1')");
  assert.equal(await claimReminderStepDelivery(db,'rb1','step-b','b'),false);
  assert.equal(await claimFriendScenarioForDelivery(db,'good',past,'a'),false);
});

test('送信結果が不明な間は旧版でも保留、明示取消後は成功応答が来ても再開しない', async () => {
  const { db, sql } = fixture();
  await ensureReminderDeliveryClaims(db);
  const claims = await Promise.all([claimReminderStepDelivery(db,'ra1','step-a','a'),claimReminderStepDelivery(db,'ra1','step-a','a')]);
  assert.equal(claims.filter(Boolean).length,1);
  assert.equal((await getFriendReminders(db,'fa'))[0].status,'held');
  // No confirmed external delivery: no synthetic delivered row or completion.
  await completeReminderIfDone(db,'ra1','ra');
  assert.equal(sql.prepare("SELECT status FROM friend_reminders WHERE id='ra1'").get().status,'cancelled');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM friend_reminder_deliveries WHERE friend_reminder_id='ra1'").get().n,0);
  await cancelFriendReminder(db,'ra1');
  assert.equal((await getFriendReminders(db,'fa'))[0].status,'cancelled');
  await markReminderStepDelivered(db,'ra1','step-a');
  await completeReminderIfDone(db,'ra1','ra');
  assert.equal(sql.prepare("SELECT status FROM friend_reminders WHERE id='ra1'").get().status,'cancelled');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM friend_reminder_deliveries WHERE friend_reminder_id='ra1'").get().n,1);
  assert.equal((await getDueReminderDeliveries(db,now,'a')).length,0);
});
