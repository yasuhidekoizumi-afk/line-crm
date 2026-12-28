import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, relative, isAbsolute, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
// Use the exact generated validation config, not an implicit config redirect.
// Never permit a remotely provisioned binding or an unbuilt entrypoint.
const redirectPath = resolve(root,'.wrangler/deploy/config.json');
const redirect = JSON.parse(readFileSync(redirectPath,'utf8'));
assert.equal(typeof redirect.configPath,'string');
const configPath = resolve(dirname(redirectPath),redirect.configPath);
const config = JSON.parse(readFileSync(configPath,'utf8'));
assert.equal(config.name,'crm-local-validation');
assert.equal(config.workers_dev,false);
assert.equal(config.preview_urls,false);
assert.equal(config.account_id ?? '','');
assert.equal(config.triggers?.crons?.length ?? 0,0);
assert.equal(config.routes?.length ?? 0,0);
assert.equal(config.d1_databases?.length,1);
assert.equal(config.d1_databases[0].binding,'DB');
assert.equal(config.d1_databases[0].database_id,'00000000-0000-4000-8000-000000000001');
assert.equal(config.d1_databases[0].database_name,'crm-validation-synthetic');
assert.equal(Object.keys(config.vars ?? {}).length,0);
assert.equal(config.r2_buckets?.length ?? 0,0);
assert.equal(Object.keys(config.env ?? {}).length,0);
assert.notEqual(config.d1_databases[0].remote,true);
assert.equal(config.services?.length ?? 0,0);
assert.equal(typeof config.main,'string');
const entry = resolve(dirname(configPath),config.main);
const rel = relative(resolve(root,'dist'),entry);
assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel)&&['.js','.mjs'].includes(extname(entry))&&statSync(entry).isFile(),'expected built validation Worker');
const temp = mkdtempSync(resolve(tmpdir(), 'crm-local-smoke-'));
const owner = 'synthetic-owner-' + randomBytes(16).toString('hex');
const staff = 'lh_' + randomBytes(16).toString('hex');
const webhookSecret = 'synthetic-webhook-' + randomBytes(16).toString('hex');
const staffHash = createHash('sha256').update(staff).digest('hex');
const endpoint = 'http://127.0.0.1:8799';
const run = (args) => {
  const result = spawnSync('pnpm', ['exec', 'wrangler', ...args], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  assert.equal(result.status, 0, 'local Wrangler command failed');
};
let worker;
try {
  // Deliberately small synthetic schema matching the routes under test.
  // Never copy, export or connect to a remotely provisioned database.
  const fixture = resolve(temp, 'fixture.sql');
  writeFileSync(fixture, `
    CREATE TABLE staff_members (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, api_key TEXT UNIQUE NOT NULL, api_key_hash TEXT, is_active INTEGER NOT NULL, last_used_at TEXT, key_expires_at TEXT);
    CREATE TABLE auth_audit_log (id TEXT PRIMARY KEY, kind TEXT, outcome TEXT, subject TEXT, path TEXT, method TEXT, country TEXT, ua_hash TEXT);
    CREATE TABLE broadcasts (id TEXT PRIMARY KEY, status TEXT NOT NULL, scheduled_at TEXT,
      title TEXT NOT NULL DEFAULT 'Lab broadcast', message_type TEXT NOT NULL DEFAULT 'text', message_content TEXT NOT NULL DEFAULT 'Synthetic draft',
      target_type TEXT NOT NULL DEFAULT 'all', target_tag_id TEXT, target_segment_id TEXT, target_friend_ids TEXT,
      sent_at TEXT, total_count INTEGER DEFAULT 0, success_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0,
      error_summary TEXT, created_at TEXT NOT NULL DEFAULT '2026-12-01', line_account_id TEXT, is_test INTEGER DEFAULT 0,
      alt_text TEXT, archived_at TEXT, holdout_pct INTEGER DEFAULT 0);
    CREATE TABLE friend_scenarios (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE staff_line_account_permissions (staff_member_id TEXT, line_account_id TEXT, account_role TEXT);
    INSERT INTO staff_line_account_permissions VALUES ('synthetic-staff','lab-a','operator');
    CREATE TABLE scenarios(id TEXT PRIMARY KEY, name TEXT, line_account_id TEXT, created_at TEXT);
    CREATE TABLE scenario_steps(id TEXT PRIMARY KEY, scenario_id TEXT);
    INSERT INTO scenarios VALUES ('scenario-a','Synthetic A','lab-a','2026-12-01'),('scenario-b','Synthetic B','lab-b','2026-12-01');
    CREATE TABLE reminders(id TEXT PRIMARY KEY, name TEXT, description TEXT, line_account_id TEXT, is_active INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE friend_reminders(id TEXT PRIMARY KEY, reminder_id TEXT, status TEXT, updated_at TEXT);
    INSERT INTO reminders VALUES ('reminder-a','Synthetic A',NULL,'lab-a',1,'2026-12-01','2026-12-01'),('reminder-b','Synthetic B',NULL,'lab-b',1,'2026-12-01','2026-12-01');
    CREATE TABLE loyalty_points(friend_id TEXT PRIMARY KEY, balance INTEGER, limited_balance INTEGER, total_spent INTEGER, rank TEXT, updated_at TEXT);
    CREATE TABLE loyalty_transactions(id TEXT PRIMARY KEY,friend_id TEXT,type TEXT,points INTEGER,balance_after INTEGER,reason TEXT,order_id TEXT,created_at TEXT,source_tx_id TEXT,idempotency_key TEXT UNIQUE);
    INSERT INTO loyalty_points VALUES ('lab-point-ok',100,20,2000,'regular',NULL), ('lab-point-hold',20,10,2000,'regular',NULL);
    INSERT INTO loyalty_transactions VALUES ('lab-award-ok','lab-point-ok','award',50,120,'purchase','1001','2026-12-01',NULL,'orders-paid:1001'), ('lab-award-hold','lab-point-hold','award',50,70,'purchase','1002','2026-12-01',NULL,'orders-paid:1002');
    CREATE TABLE friend_reminder_deliveries (friend_reminder_id TEXT, reminder_step_id TEXT);
    INSERT INTO staff_members (id,name,role,api_key,api_key_hash,is_active)
      VALUES ('synthetic-staff','Test staff','staff','revoked:synthetic-staff','${staffHash}',1);
    INSERT INTO broadcasts (id,status,scheduled_at,line_account_id)
      VALUES ('future-broadcast','scheduled','2099-01-01T00:00:00Z','lab-a'),
             ('overdue-broadcast','scheduled','2000-01-01T00:00:00Z','lab-b');
    INSERT INTO friend_scenarios VALUES ('held-enrollment','paused');
  `);
  // Local D1 is isolated using a fresh persistence directory.
  run(['d1','execute','DB','--config',configPath,'--local','--file',fixture,'--persist-to',temp]);
  worker = spawn('pnpm', ['exec','wrangler','dev','--config',configPath,'--no-bundle','--local','--ip','127.0.0.1','--port','8799','--persist-to',temp,'--var','API_KEY:' + owner,'--var','SHOPIFY_WEBHOOK_SECRET:' + webhookSecret], {
    cwd: root, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (worker.exitCode !== null) throw new Error('Local Worker stopped');
    try {
      if ((await fetch(endpoint + '/openapi.json', { headers: {Connection:'close'}, signal: AbortSignal.timeout(1000) })).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(500);
  }
  assert.ok(ready, 'local Worker did not start');
  // Wrangler's local dev proxy may still be settling/rebuilding immediately
  // after the first ready response. Require a short stable readiness window
  // before the first synthetic mutation. This does not retry any mutation,
  // skip a safety assertion, or treat a 503 as success.
  for (let i = 0; i < 3; i++) {
    await delay(1000);
    assert.equal(worker.exitCode, null, 'local Worker exited while settling');
    const health = await fetch(endpoint + '/openapi.json', {
      headers: {Connection:'close'}, signal: AbortSignal.timeout(3000),
    });
    assert.equal(health.status, 200, 'local Worker did not remain ready');
    await health.arrayBuffer();
  }
  // Keep each synthetic HTTP request on a fresh connection: local Wrangler's
  // proxy can lose reused connections and report misleading mid-request restarts.
  // Do not retry any mutation or accept 503 responses.
  const request = async (path, method='GET', token, body) => {
    const result = await fetch(endpoint + path, { method, headers: { Connection:'close', ...(token ? {Authorization:'Bearer ' + token} : {}), ...(body ? {'Content-Type':'application/json'} : {}) }, ...(body ? {body:JSON.stringify(body)} : {}), signal: AbortSignal.timeout(10000) });
    assert.ok((result.headers.get('content-type') ?? '').includes('application/json'),
      `Local smoke returned non-JSON HTTP ${result.status} for ${method}; no request was retried`);
    const json = await result.json();
    return { status: result.status, ...json };
  };
  const base = '/api/emergency';
  assert.equal((await request(base + '/status')).status, 401);
  assert.equal((await request(base + '/broadcast-status')).status, 401);
  assert.equal((await request(base + '/status','GET',staff)).status, 403);
  assert.deepEqual((await request(base + '/broadcast-status','GET',staff)).data, {paused:false});
  assert.equal((await request(base + '/broadcast-status','POST',staff)).status, 403);
  assert.equal((await request(base + '/stop-broadcasts','POST',staff)).status, 403);
  let status = await request(base + '/status','GET',owner);
  assert.equal(status.status, 200);
  assert.equal(status.data.paused, false);
  assert.equal(status.data.scheduledBroadcasts, 2);
  assert.equal(status.data.pausedScenarioEnrollments, 1);
  assert.equal(status.data.dueOrInvalidBroadcasts, 1);
  assert.equal((await request(base + '/stop-broadcasts','POST',owner)).status, 200);
  status = await request(base + '/status','GET',owner);
  assert.equal(status.data.paused, true);
  assert.deepEqual((await request(base + '/broadcast-status','GET',staff)).data, {paused:true});
  assert.equal((await request('/api/emergency/status','GET',staff)).status,403);
  assert.equal(status.data.scheduledBroadcasts, 2, 'stop must preserve the reservation');
  assert.equal((await request(base + '/resume-broadcasts','POST',owner)).status, 400);
  assert.equal((await request(base + '/status','GET',owner)).data.paused, true);
  assert.equal((await request(base + '/resume-broadcasts','POST',staff,{acknowledgePendingDeliveries:true})).status, 403);
  assert.equal((await request(base + '/resume-broadcasts','POST',owner,{acknowledgePendingDeliveries:true})).status, 200);
  status = await request(base + '/status','GET',owner);
  assert.equal(status.data.paused, false);
  assert.equal(status.data.scheduledBroadcasts, 2);
  assert.deepEqual((await request(base + '/broadcast-status','GET',staff)).data, {paused:false});
  assert.deepEqual((await request(base + '/broadcast-status','GET',owner)).data, {paused:false});
  // Ordinary assigned-account staff workflow: list, create draft, edit, archive, delete.
  // Never schedule, test-send or deliver a message in this smoke.
  const ownBroadcasts = await request('/api/broadcasts?lineAccountId=lab-a','GET',staff);
  assert.equal(ownBroadcasts.status,200);
  assert.deepEqual(ownBroadcasts.data.map(x=>x.id),['future-broadcast']);
  assert.equal((await request('/api/broadcasts?lineAccountId=lab-b','GET',staff)).status,403);
  const draft = {title:'Synthetic draft', messageType:'text',messageContent:'Never send',targetType:'all',lineAccountId:'lab-a'};
  assert.equal((await request('/api/broadcasts','POST',staff,{...draft,lineAccountId:'lab-b'})).status,403);
  assert.equal((await request('/api/broadcasts','POST',staff,{...draft,lineAccountId:null})).status,403);
  const created = await request('/api/broadcasts','POST',staff,draft);
  assert.equal(created.status,201);
  assert.equal(created.data.status,'draft');
  const draftPath = '/api/broadcasts/' + created.data.id;
  assert.equal((await request(draftPath,'GET',staff)).status,200);
  assert.equal((await request(draftPath,'PUT',staff,{title:'Updated synthetic draft'})).data.title,'Updated synthetic draft');
  assert.equal((await request(draftPath+'/archive','POST',staff)).status,200);
  assert.equal((await request(draftPath+'/unarchive','POST',staff)).status,200);
  assert.equal((await request(draftPath,'DELETE',staff)).status,200);
  for (const [method,suffix,body] of [
    ['PUT','',{title:'Rejected'}], ['POST','/archive'], ['POST','/unarchive'],
    ['POST','/reset'], ['DELETE',''], ['POST','/send']
  ]) {
    assert.equal((await request('/api/broadcasts/overdue-broadcast'+suffix,method,staff,body)).status,403);
  }
  assert.equal((await request('/api/broadcasts/validate','POST',staff,{...draft,lineAccountId:'lab-b'})).status,403);
  // Exercise actual built Hono routes, not just helper functions.
  assert.equal((await request('/api/staff/me','GET',owner)).data.role, 'owner');
  assert.equal((await request('/api/staff/me','GET',staff)).data.role, 'staff');
  for(const [path,id] of [['/api/scenarios','scenario-a'],['/api/reminders','reminder-a']]) {
    assert.equal((await request(path)).status,401);
    assert.equal((await request(path,'GET',staff)).status,403);
    assert.equal((await request(path+'?lineAccountId=lab-b','GET',staff)).status,403);
    const own = await request(path+'?lineAccountId=lab-a','GET',staff);
    assert.equal(own.status,200);
    assert.deepEqual(own.data.map(x=>x.id),[id]);
    assert.equal((await request(path,'GET',owner)).data.length,2);
  }
  assert.equal((await request('/api/internal/scheduled-broadcasts/run','POST')).status,401);
  const cancellation = async (id,valid=true) => {
    const raw = JSON.stringify({id});
    const sig = valid ? createHmac('sha256',webhookSecret).update(raw).digest('base64') : 'invalid';
    const result = await fetch(endpoint+'/api/shopify/webhooks/orders-cancelled', {
      method:'POST',headers:{Connection:'close','Content-Type':'application/json','X-Shopify-Hmac-Sha256':sig},body:raw,
      signal:AbortSignal.timeout(10000)
    });
    return { status: result.status, ...(await result.json()) };
  };
  assert.equal((await cancellation(1001,false)).status,401);
  const applied = await cancellation(1001);
  assert.equal(applied.status,200);
  assert.equal(applied.data.status,'applied');
  assert.equal(applied.data.balance,50);
  assert.equal((await cancellation(1001)).data.status,'already_refunded');
  assert.equal((await cancellation(1002)).data.status,'requires_review');
  assert.equal((await cancellation(1002)).data.status,'requires_review');
  status = await request(base+'/status','GET',owner);
  assert.equal(status.data.pointCancellationReviews,1);
  assert.equal(status.data.legacyPointRollbackBlocked,true);
  console.log('Built Worker + local D1: auth, account isolation, scenarios/reminders, emergency stop/resume, staff broadcast draft and account boundaries, signed Shopify cancellation, replay, and rollback warning passed. No integration credentials or external sends.');
} finally {
  if (worker && worker.exitCode === null) {
    worker.kill('SIGTERM');
    await Promise.race([new Promise(resolve => worker.once('exit',resolve)), delay(3000)]);
  }
  rmSync(temp,{recursive:true,force:true});
}
