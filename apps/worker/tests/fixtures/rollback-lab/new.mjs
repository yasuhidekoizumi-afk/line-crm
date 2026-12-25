const JST_OFFSET_MS = 9 * 60 * 60_000;
function jstNow() {
    return toJstString(new Date());
}
function toJstString(date) {
    const jst = new Date(date.getTime() + JST_OFFSET_MS);
    return jst.toISOString().slice(0, -1) + '+09:00';
}
function isTimeBefore(a, b) {
    return new Date(a).getTime() <= new Date(b).getTime();
}
async function getReminderSteps(db, reminderId) {
    const result = await db.prepare(`SELECT * FROM reminder_steps WHERE reminder_id = ? ORDER BY offset_minutes ASC`).bind(reminderId).all();
    return result.results;
}
async function getDueReminderDeliveries(db, now, lineAccountId) {
    const activeReminders = await db.prepare(`SELECT fr.* FROM friend_reminders fr
              INNER JOIN reminders r ON r.id = fr.reminder_id
              INNER JOIN friends f ON f.id = fr.friend_id
              WHERE fr.status = 'active' AND r.is_active = 1
                AND f.line_account_id IS ? AND r.line_account_id IS ?`).bind(lineAccountId, lineAccountId).all();
    const results = [];
    for (const fr of activeReminders.results){
        const steps = await getReminderSteps(db, fr.reminder_id);
        const delivered = await db.prepare(`SELECT reminder_step_id FROM friend_reminder_deliveries WHERE friend_reminder_id = ?\n        UNION SELECT reminder_step_id FROM friend_reminder_delivery_claims WHERE friend_reminder_id = ?`).bind(fr.id, fr.id).all();
        const deliveredIds = new Set(delivered.results.map((d)=>d.reminder_step_id));
        const dueSteps = steps.filter((step)=>{
            if (deliveredIds.has(step.id)) return false;
            const targetTime = new Date(fr.target_date).getTime() + step.offset_minutes * 60_000;
            return targetTime <= new Date(now).getTime();
        });
        if (dueSteps.length > 0) {
            results.push({
                ...fr,
                steps: dueSteps
            });
        }
    }
    return results;
}
async function ensureReminderDeliveryClaims(db) {
    await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS friend_reminder_delivery_claims (
    friend_reminder_id TEXT NOT NULL,
    reminder_step_id TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    PRIMARY KEY (friend_reminder_id, reminder_step_id)
  )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS friend_reminder_delivery_holds (
    friend_reminder_id TEXT PRIMARY KEY,
    reminder_step_id TEXT NOT NULL,
    hold_id TEXT NOT NULL UNIQUE,
    claimed_at TEXT NOT NULL,
    operator_cancelled INTEGER NOT NULL DEFAULT 0
  )`)
    ]);
}
async function claimReminderStepDelivery(db, friendReminderId, reminderStepId, lineAccountId) {
    const holdId = crypto.randomUUID();
    const claimedAt = jstNow();
    const results = await db.batch([
        db.prepare(`INSERT OR IGNORE INTO friend_reminder_delivery_holds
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
           WHERE cl.friend_reminder_id = fr.id AND cl.reminder_step_id = rs.id)`).bind(holdId, claimedAt, friendReminderId, reminderStepId, lineAccountId, lineAccountId),
        db.prepare(`INSERT OR IGNORE INTO friend_reminder_delivery_claims
        (friend_reminder_id, reminder_step_id, claimed_at)
      SELECT friend_reminder_id, reminder_step_id, claimed_at FROM friend_reminder_delivery_holds
      WHERE friend_reminder_id = ? AND hold_id = ?`).bind(friendReminderId, holdId),
        db.prepare(`UPDATE friend_reminders SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND status = 'active' AND EXISTS (
        SELECT 1 FROM friend_reminder_delivery_holds WHERE friend_reminder_id = ? AND hold_id = ?
      )`).bind(claimedAt, friendReminderId, friendReminderId, holdId)
    ]);
    return results.every((result)=>(result.meta?.changes ?? 0) === 1);
}
async function markReminderStepDelivered(db, friendReminderId, reminderStepId) {
    const id = crypto.randomUUID();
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
        WHERE d.friend_reminder_id = ? AND d.reminder_step_id = ?)`).bind(friendReminderId, reminderStepId, friendReminderId, reminderStepId)
    ]);
}
async function cancelFriendReminder(db, id) {
    await ensureReminderDeliveryClaims(db);
    await db.batch([
        db.prepare(`UPDATE friend_reminder_delivery_holds SET operator_cancelled = 1 WHERE friend_reminder_id = ?`).bind(id),
        db.prepare(`UPDATE friend_reminders SET status = 'cancelled', updated_at = ? WHERE id = ?`).bind(jstNow(), id)
    ]);
}
async function completeReminderIfDone(db, friendReminderId, reminderId) {
    const totalSteps = await db.prepare(`SELECT COUNT(*) as count FROM reminder_steps WHERE reminder_id = ?`).bind(reminderId).first();
    const deliveredSteps = await db.prepare(`SELECT COUNT(*) as count FROM friend_reminder_deliveries WHERE friend_reminder_id = ?`).bind(friendReminderId).first();
    if (totalSteps && deliveredSteps && deliveredSteps.count >= totalSteps.count) {
        await db.prepare(`UPDATE friend_reminders SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'active'`).bind(jstNow(), friendReminderId).run();
    }
}


const VERSION = "new";
const LAB_MARKER = 'synthetic-only-v1';
const FIXTURE_TIME = '2026-12-24T00:00:00+09:00';
const PROBE_TIME = '2026-12-25T00:00:00+09:00';
function requireIt(value, label) { if (!value) throw new Error(label); }
async function initialize(db) {
  const schema = [
    "CREATE TABLE IF NOT EXISTS friends(id TEXT PRIMARY KEY,line_account_id TEXT,is_following INTEGER)",
    "CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY,line_account_id TEXT,is_active INTEGER)",
    "CREATE TABLE IF NOT EXISTS friend_reminders(id TEXT PRIMARY KEY,friend_id TEXT,reminder_id TEXT,target_date TEXT,status TEXT CHECK(status IN ('active','completed','cancelled')),updated_at TEXT,created_at TEXT,metadata TEXT)",
    "CREATE TABLE IF NOT EXISTS reminder_steps(id TEXT PRIMARY KEY,reminder_id TEXT,offset_minutes INTEGER)",
    "CREATE TABLE IF NOT EXISTS friend_reminder_deliveries(id TEXT PRIMARY KEY,friend_reminder_id TEXT,reminder_step_id TEXT,delivered_at TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(friend_reminder_id,reminder_step_id))",
    "CREATE TABLE IF NOT EXISTS system_flags(key TEXT PRIMARY KEY,value TEXT)",
  ];
  const fixtures = [
    "INSERT OR IGNORE INTO friends VALUES ('lab-friend','lab-account',1)",
    "INSERT OR IGNORE INTO reminders VALUES ('lab-hold-r','lab-account',1),('lab-ok-r','lab-account',1),('lab-cancel-r','lab-account',1)",
    "INSERT OR IGNORE INTO reminder_steps VALUES ('lab-hold-step','lab-hold-r',0),('lab-hold-step-2','lab-hold-r',0),('lab-ok-step','lab-ok-r',0),('lab-cancel-step','lab-cancel-r',0)",
  ];
  await db.batch(schema.map(q => db.prepare(q)));
  await db.batch(fixtures.map(q => db.prepare(q)));
  await db.batch(['hold','ok','cancel'].map(name => db.prepare("INSERT OR IGNORE INTO friend_reminders(id,friend_id,reminder_id,target_date,status,updated_at,created_at) VALUES (?, 'lab-friend', ?, ?, 'active', ?, ?)").bind('lab-'+name,'lab-'+name+'-r',FIXTURE_TIME,FIXTURE_TIME,FIXTURE_TIME)));
}
async function exercise(db) {
  if (VERSION !== 'new') throw new Error('Only the new probe can exercise claims');
  await ensureReminderDeliveryClaims(db);
  const claims = await Promise.all([
    claimReminderStepDelivery(db,'lab-hold','lab-hold-step','lab-account'),
    claimReminderStepDelivery(db,'lab-hold','lab-hold-step','lab-account')
  ]);
  requireIt(claims.filter(Boolean).length === 1,'one durable claim required');
  requireIt(!await claimReminderStepDelivery(db,'lab-hold','lab-hold-step-2','lab-account'),'whole enrollment must be held');
  requireIt(await claimReminderStepDelivery(db,'lab-ok','lab-ok-step','lab-account'),'confirmed fixture claim');
  // No external send: emulate a confirmed response for the synthetic fixture.
  await markReminderStepDelivered(db,'lab-ok','lab-ok-step');
  await completeReminderIfDone(db,'lab-ok','lab-ok-r');
  requireIt(await claimReminderStepDelivery(db,'lab-cancel','lab-cancel-step','lab-account'),'cancel fixture claim');
  await cancelFriendReminder(db,'lab-cancel');
  await markReminderStepDelivered(db,'lab-cancel','lab-cancel-step');
  await completeReminderIfDone(db,'lab-cancel','lab-cancel-r');
  return { duplicate_claims_prevented: true, external_sends: 0 };
}
async function snapshot(db) {
  const due = VERSION === 'new' ? await (async()=>{await ensureReminderDeliveryClaims(db);return getDueReminderDeliveries(db,PROBE_TIME,'lab-account')})() : await getDueReminderDeliveries(db,PROBE_TIME);
  const states = await db.prepare("SELECT id,status FROM friend_reminders WHERE friend_id='lab-friend' ORDER BY id").all();
  const delivered = await db.prepare("SELECT friend_reminder_id,reminder_step_id FROM friend_reminder_deliveries WHERE friend_reminder_id IN ('lab-hold','lab-ok','lab-cancel') ORDER BY friend_reminder_id").all();
  return { version:VERSION, due:due.map(row=>({id:row.id,steps:row.steps.map(step=>step.id)})), states: states.results, confirmed_deliveries:delivered.results, external_sends:0 };
}
export default { async fetch(request, env) {
  try {
    const marker=await env.DB.prepare("SELECT value FROM crm_rollback_lab_identity WHERE value=?").bind(LAB_MARKER).first();
    if (!marker) return Response.json({ error:'wrong or uninitialized test database' },{status:403});
    const path=new URL(request.url).pathname;
    if (request.method==='GET' && path==='/lab/probe') return Response.json(await snapshot(env.DB));
    if (request.method==='POST' && request.headers.get('X-CRM-Rollback-Lab')==='synthetic-only') {
      if(path==='/lab/initialize') {await initialize(env.DB);return Response.json(await snapshot(env.DB));}
      if(path==='/lab/exercise') {const result=await exercise(env.DB);return Response.json({...result,...await snapshot(env.DB)});}
    }
    return Response.json({ error:'synthetic lab only' },{status:404});
  } catch (e) { return Response.json({version:VERSION,error:String(e.message)},{status:500}); }
}};