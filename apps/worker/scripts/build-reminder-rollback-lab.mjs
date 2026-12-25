// Generate a standalone, synthetic-only Cloudflare Worker from the actual
// reminder DB helpers in the selected source tree. No integration code, keys,
// scheduled handler or external fetch is included. Never bind to production.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const [mode, sourceRoot] = process.argv.slice(2);
if (!['old', 'new'].includes(mode) || !sourceRoot) throw new Error('Usage: node build-reminder-rollback-lab.mjs old|new <source-root>');
const dbRoot = resolve(sourceRoot, 'packages/db/src');
const utils = readFileSync(resolve(dbRoot, 'utils.ts'), 'utf8');
const helpers = readFileSync(resolve(dbRoot, 'reminders.ts'), 'utf8').replace(/^import \{ jstNow \} from '\.\/utils\.js';\s*/m, '');
if (/^import\s/m.test(helpers)) throw new Error('Unexpected external dependency');
const names = ['getReminderSteps', 'getDueReminderDeliveries', ...(mode === 'new' ? [
  'ensureReminderDeliveryClaims', 'claimReminderStepDelivery', 'markReminderStepDelivered',
  'cancelFriendReminder', 'completeReminderIfDone',
] : [])];
const selected = names.map(name => {
  const start = helpers.indexOf(`export async function ${name}(`);
  if (start < 0) throw new Error(`Missing helper: ${name}`);
  const end = helpers.indexOf('\nexport ', start + 1);
  return helpers.slice(start, end < 0 ? undefined : end);
}).join('\n');
const source = stripTypeScriptTypes(`${utils}\n${selected}`.replace(/^export\s+/gm, ''), { mode: 'transform' });
const probe = `
const VERSION = ${JSON.stringify(mode)};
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
}};`;
process.stdout.write(source + '\n' + probe);
