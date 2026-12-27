import test from 'node:test';
import assert from 'node:assert/strict';
import { ORIGINAL_CRONS, SAFETY_SQL, COMPATIBLE_SAFETY_SQL, COMPATIBLE_BASELINE_SHA, leaseFingerprint, isSafeWork, preflight, recover, createApi, validateContext } from './recovery-lease.mjs';

const PREVIOUS = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';
const now = () => 1000;
const options = {deadline: 999, now};
const clear = () => ({due_or_invalid:0,sending:0,scenarios:0,reminders:0,email_campaigns:0,email_flows:0,running_cron:0,webhook_unresolved:0,negative_balances:0,new_safety_tables:0});

function fixture({version=PREVIOUS, crons=[], watcher='disabled_manually', safety=clear(), deploymentBusy=false, watchdogBusy=false}={}) {
  const state = {version, crons:[...crons], watcher, safety, deploymentBusy, watchdogBusy, writes:[]};
  return {state, api:{
    version: async()=>state.version,
    crons: async()=>[...state.crons],
    watchdog: async()=>state.watcher,
    noDeployments: async()=>{if(state.deploymentBusy) throw Error('DEPLOYMENT_NOT_DRAINED');},
    noWatchdogRuns: async()=>{if(state.watchdogBusy) throw Error('WATCHDOG_NOT_DRAINED');},
    safety: async()=>state.safety,
    restoreCrons: async()=>{state.writes.push('cron');state.crons=[...ORIGINAL_CRONS];},
    enableWatchdog: async()=>{state.writes.push('watchdog');state.watcher='active';},
  }};
}

test('preflight verifies normal baseline and performs no mutations', async()=>{
  const {api,state}=fixture({crons:[...ORIGINAL_CRONS],watcher:'active',safety:{...clear(),running_cron:1}});
  assert.equal(await preflight(api,PREVIOUS),'READY');
  assert.deepEqual(state.writes,[]);
});
test('preflight refuses non-normal baseline without writing', async()=>{
  const {api,state}=fixture();
  await assert.rejects(preflight(api,PREVIOUS),/BASELINE_CRON_NOT_NORMAL/);
  assert.deepEqual(state.writes,[]);
});
test('operator disconnect after pause: timed recovery restores exact Cron then watchdog', async()=>{
  const {api,state}=fixture();
  assert.equal(await recover(api,PREVIOUS,options),'RESTORED');
  assert.deepEqual(state.writes,['cron','watchdog']);
  assert.deepEqual(state.crons,[...ORIGINAL_CRONS]);
  assert.equal(state.watcher,'active');
});
test('partial pause is recovered without duplicate schedules', async()=>{
  const {api,state}=fixture({crons:['0 * * * *'],watcher:'active'});
  assert.equal(await recover(api,PREVIOUS,options),'RESTORED');
  assert.deepEqual(state.writes,['cron']);
  assert.deepEqual(state.crons,[...ORIGINAL_CRONS]);
});
test('Cron already recovered by operator; only watchdog resumes',async()=>{
  const {api,state}=fixture({crons:ORIGINAL_CRONS});
  assert.equal(await recover(api,PREVIOUS,options),'RESTORED');
  assert.deepEqual(state.writes,['watchdog']);
});
test('fully restored by operator is an idempotent no-op',async()=>{
  const {api,state}=fixture({crons:ORIGINAL_CRONS,watcher:'active',safety:{...clear(),running_cron:1}});
  assert.equal(await recover(api,PREVIOUS,options),'ALREADY_NORMAL');
  assert.deepEqual(state.writes,[]);
});
test('cancelled wait before deadline never resumes',async()=>{
  const {api,state}=fixture();
  await assert.rejects(recover(api,PREVIOUS,{deadline:1001,now}),/LEASE_NOT_EXPIRED/);
  assert.deepEqual(state.writes,[]);
});
test('new Worker version never resumes automatically',async()=>{
  const {api,state}=fixture({version:NEW});
  await assert.rejects(recover(api,PREVIOUS,options),/VERSION_CHANGED/);
  assert.deepEqual(state.writes,[]);
});
test('unknown Cron change never overwritten',async()=>{
  const {api,state}=fixture({crons:['*/7 * * * *']});
  await assert.rejects(recover(api,PREVIOUS,options),/CRON_CHANGED_EXTERNALLY/);
  assert.deepEqual(state.writes,[]);
});
test('duplicate schedules never overwritten',async()=>{
  const {api,state}=fixture({crons:['* * * * *','* * * * *']});
  await assert.rejects(recover(api,PREVIOUS,options),/CRON_CHANGED_EXTERNALLY/);
  assert.deepEqual(state.writes,[]);
});
for (const [name, args, code] of [
  ['active deployment',{deploymentBusy:true},/DEPLOYMENT_NOT_DRAINED/],
  ['queued/running watchdog',{watchdogBusy:true},/WATCHDOG_NOT_DRAINED/],
  ['overdue reservation',{safety:{...clear(),due_or_invalid:1}},/UNSAFE_PENDING_WORK/],
  ['ambiguous new-version migration',{safety:{...clear(),new_safety_tables:1}},/UNSAFE_PENDING_WORK/],
  ['negative balances',{safety:{...clear(),negative_balances:1}},/UNSAFE_PENDING_WORK/],
  ['pending webhook',{safety:{...clear(),webhook_unresolved:1}},/UNSAFE_PENDING_WORK/],
  ['running cron',{safety:{...clear(),running_cron:1}},/UNSAFE_PENDING_WORK/],
]) test(name+' blocks all recovery writes', async()=>{
  const {api,state}=fixture(args);
  await assert.rejects(recover(api,PREVIOUS,options),code);
  assert.deepEqual(state.writes,[]);
});
test('version changed between checks: no write',async()=>{
  const {api,state}=fixture();let call=0;
  api.version=async()=>++call===1?PREVIOUS:NEW;
  await assert.rejects(recover(api,PREVIOUS,options),/VERSION_CHANGED/);
  assert.deepEqual(state.writes,[]);
});
test('Cron changed between checks: no write',async()=>{
  const {api,state}=fixture();let call=0;
  api.crons=async()=>++call===1?[]:['0 * * * *'];
  await assert.rejects(recover(api,PREVIOUS,options),/STATE_CHANGED/);
  assert.deepEqual(state.writes,[]);
});
test('ambiguous Cron PUT that committed is verified and proceeds once',async()=>{
  const {api,state}=fixture();
  api.restoreCrons=async()=>{state.writes.push('cron');state.crons=[...ORIGINAL_CRONS];throw Error('timeout');};
  assert.equal(await recover(api,PREVIOUS,options),'RESTORED');
  assert.deepEqual(state.writes,['cron','watchdog']);
});
test('ambiguous Cron PUT without verified result never starts watchdog',async()=>{
  const {api,state}=fixture();
  api.restoreCrons=async()=>{state.writes.push('cron');throw Error('timeout');};
  await assert.rejects(recover(api,PREVIOUS,options),/CRON_RESTORE_UNVERIFIED/);
  assert.deepEqual(state.writes,['cron']);
});
test('watchdog enable timeout after commit is verified, no duplicate write',async()=>{
  const {api,state}=fixture();
  api.enableWatchdog=async()=>{state.writes.push('watchdog');state.watcher='active';throw Error('timeout');};
  assert.equal(await recover(api,PREVIOUS,options),'RESTORED');
  assert.deepEqual(state.writes,['cron','watchdog']);
});
test('watchdog enable fails: restored Cron stays enabled; recovery reports failure',async()=>{
  const {api,state}=fixture();
  api.enableWatchdog=async()=>{state.writes.push('watchdog');throw Error('timeout');};
  await assert.rejects(recover(api,PREVIOUS,options),/WATCHDOG_RESTORE_UNVERIFIED/);
  assert.deepEqual(state.crons,[...ORIGINAL_CRONS]);
  assert.deepEqual(state.writes,['cron','watchdog']);
});
test('state cannot resume if version changes after Cron restore',async()=>{
  const {api,state}=fixture();
  api.restoreCrons=async()=>{state.writes.push('cron');state.crons=[...ORIGINAL_CRONS];state.version=NEW;};
  await assert.rejects(recover(api,PREVIOUS,options),/VERSION_CHANGED/);
  assert.deepEqual(state.writes,['cron']);
});

function context() {
  const account='a'.repeat(32),sha='b'.repeat(40);
  const config={name:'oryzae-line-crm',account_id:account,d1_databases:[{binding:'DB',database_id:PREVIOUS}]};
  const env={GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',
    GITHUB_SHA:sha,APPROVED_SHA:sha,APPROVED_PREVIOUS_VERSION:PREVIOUS,GITHUB_REPOSITORY:'demo/repo',
    GH_TOKEN:'synthetic-github',CLOUDFLARE_API_TOKEN:'synthetic-cloudflare',
    CLOUDFLARE_ACCOUNT_ID:account,CRM_PRODUCTION_CONFIG_JSON:JSON.stringify(config)};
  return {env,config};
}
test('only matching main manual execution and exact production target accepted',()=>{
  const {env,config}=context();
  assert.deepEqual(validateContext(env,'preflight'),config);
  for (const patch of [{GITHUB_EVENT_NAME:'pull_request'},{GITHUB_REF:'refs/heads/test'},
    {APPROVED_SHA:'c'.repeat(40)},{APPROVED_PREVIOUS_VERSION:'bad'},
    {CRM_PRODUCTION_CONFIG_JSON:JSON.stringify({...config,name:'test-worker'})},
    {CRM_PRODUCTION_CONFIG_JSON:JSON.stringify({...config,account_id:'c'.repeat(32)})}]) {
    assert.throws(()=>validateContext({...env,...patch},'preflight'));
  }
});

function mockTransport({malformedD1=false,failedRead=false}={}) {
  const calls=[];
  const response=(data,status=200)=>new Response(status===204?null:JSON.stringify(data),{status});
  const request=async(url,init)=>{
    const method=init.method; const body=init.body?JSON.parse(init.body):undefined;
    calls.push({url,method,body,redirect:init.redirect});
    if(failedRead)return response({},403);
    if(url.endsWith('/deployments'))return response({success:true,result:{deployments:[{versions:[{percentage:100,version_id:PREVIOUS}]}]}});
    if(url.endsWith('/schedules'))return response({success:true,result:{schedules:[]}});
    if(url.endsWith('/query'))return response({success:true,result:[{success:true,results:[malformedD1?{}:clear()]}]});
    if(url.includes('/runs?'))return response({total_count:0,workflow_runs:[]});
    if(url.endsWith('/enable'))return response(null,204);
    if(url.endsWith('scheduled-broadcast-watchdog.yml'))return response({state:'disabled_manually'});
    throw Error('unexpected route');
  };
  return {calls,request};
}
test('API uses fixed paths, aggregate SELECT only, exact Cron body, no redirect or message sends',async()=>{
  const {env,config}=context();const {calls,request}=mockTransport();
  const api=createApi({env,config,request});
  assert.equal(await api.version(),PREVIOUS);assert.deepEqual(await api.crons(),[]);
  assert.equal(await api.watchdog(),'disabled_manually');
  await api.noDeployments();await api.noWatchdogRuns();assert.deepEqual(await api.safety(),clear());
  await api.restoreCrons();await api.enableWatchdog();
  assert.ok(calls.every(c=>c.redirect==='error'));
  const writes=calls.filter(c=>c.method==='PUT');
  assert.equal(writes.length,2);
  assert.ok(writes[0].url.endsWith('/schedules'));
  assert.deepEqual(writes[0].body,ORIGINAL_CRONS.map(cron=>({cron})));
  assert.ok(writes[1].url.endsWith('/scheduled-broadcast-watchdog.yml/enable'));
  const posts=calls.filter(c=>c.method==='POST');assert.equal(posts.length,1);
  assert.deepEqual(posts[0].body,{sql:SAFETY_SQL});
  assert.match(SAFETY_SQL,/^SELECT/);
  assert.doesNotMatch(SAFETY_SQL,/\b(?:DELETE|INSERT|UPDATE|DROP|ALTER)\b/i);
});
test('API forbids malformed D1 result or read failure',async()=>{
  const {env,config}=context();
  await assert.rejects(createApi({env,config,request:mockTransport({malformedD1:true}).request}).safety(),/D1_UNVERIFIED/);
  await assert.rejects(createApi({env,config,request:mockTransport({failedRead:true}).request}).version(),/UPSTREAM_API_FAILED/);
});

test('aggregate SQL actually executes in an isolated SQLite DB and detects every unsafe category', async()=>{
  const {spawnSync}=await import('node:child_process');
  const python=`
import json, sqlite3, sys
db=sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE broadcasts(status TEXT, scheduled_at TEXT);
CREATE TABLE friend_scenarios(status TEXT);
CREATE TABLE friend_reminders(status TEXT);
CREATE TABLE email_campaigns(status TEXT);
CREATE TABLE email_flow_enrollments(status TEXT);
CREATE TABLE cron_execution_logs(status TEXT);
CREATE TABLE webhook_inbox(status TEXT);
CREATE TABLE loyalty_points(balance INTEGER, limited_balance INTEGER);
""")
db.row_factory=sqlite3.Row
sql=sys.stdin.read()
print(json.dumps(dict(db.execute(sql).fetchone())))
db.executescript("""
INSERT INTO broadcasts VALUES ('scheduled', '2000-01-01'), ('scheduled',NULL), ('scheduled','2099-01-01'), ('sending',NULL);
INSERT INTO friend_scenarios VALUES ('active'), ('paused');
INSERT INTO friend_reminders VALUES ('active');
INSERT INTO email_campaigns VALUES ('scheduled'), ('sending');
INSERT INTO email_flow_enrollments VALUES ('active');
INSERT INTO cron_execution_logs VALUES ('running');
INSERT INTO webhook_inbox VALUES ('pending'),('failed'),('processing');
INSERT INTO loyalty_points VALUES (-1,0),(0,-1);
CREATE TABLE friend_reminder_delivery_claims(id INTEGER);
CREATE TABLE friend_reminder_delivery_holds(id INTEGER);
CREATE TABLE loyalty_cancellation_reviews(id INTEGER);
""")
print(json.dumps(dict(db.execute(sql).fetchone())))
`;
  const result=spawnSync('python3',['-c',python],{input:SAFETY_SQL,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const [initial,unsafe]=result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(initial,clear());
  assert.deepEqual(unsafe,{due_or_invalid:2,sending:1,scenarios:2,reminders:1,email_campaigns:2,email_flows:1,running_cron:1,webhook_unresolved:3,negative_balances:2,new_safety_tables:3});
});

test('private target diagnostic reports only fixed failed predicate labels, not values', () => {
  const {env,config}=context();
  const secretLike='never-print-private-config-identifier';
  const bad={...config,name:secretLike,account_id:secretLike,d1_databases:[{binding:secretLike,database_id:secretLike}]};
  assert.throws(()=>validateContext({...env,CRM_PRODUCTION_CONFIG_JSON:JSON.stringify(bad)},'preflight'),e=>{
    assert.equal(e.message,'INVALID_PRODUCTION_TARGET_WORKER_NAME_ACCOUNT_MATCH_D1_BINDING_D1_ID_FORMAT');
    assert.ok(!e.message.includes(secretLike));
    return true;
  });
  assert.throws(()=>validateContext({...env,CRM_PRODUCTION_CONFIG_JSON:'null'},'preflight'),/INVALID_PRODUCTION_TARGET/);
});
test('API failures identify only the fixed upstream stage without URL, body, or token',async()=>{
  const {env,config}=context();
  const api=createApi({env,config,request:async()=>{throw Error('never-print-private-transport-data');}});
  await assert.rejects(api.version(),{message:'UPSTREAM_API_FAILED_CF_DEPLOYMENTS'});
  await assert.rejects(api.crons(),{message:'UPSTREAM_API_FAILED_CF_SCHEDULES'});
  await assert.rejects(api.safety(),{message:'UPSTREAM_API_FAILED_CF_D1_QUERY'});
  await assert.rejects(api.watchdog(),{message:'UPSTREAM_API_FAILED_GH_WATCHDOG'});
  await assert.rejects(api.noDeployments(),{message:'UPSTREAM_API_FAILED_GH_RUNS'});
});

const compatibleClear=()=>({...clear(),new_safety_tables:3,unresolved_claims:0,reminder_holds:0,cancellation_reviews:0,scenario_holds:0,email_holds:0,campaign_holds:0});
function compatibleFixture(options={}){
  const f=fixture({safety:compatibleClear(),...options});
  f.api.mode='compatible';
  f.api.verifyCheckpoint=async()=>{};
  return f;
}
test('compatible preflight and timeout recovery accept expected tables only on verified unchanged checkpoint',async()=>{
  const f=compatibleFixture({crons:ORIGINAL_CRONS,watcher:'active'});
  assert.equal(await preflight(f.api,PREVIOUS),'READY');
  assert.deepEqual(f.state.writes,[]);
  f.state.crons=[];f.state.watcher='disabled_manually';
  assert.equal(await recover(f.api,PREVIOUS,options),'RESTORED');
  assert.deepEqual(f.state.writes,['cron','watchdog']);
});
for(const [key,value] of [['new_safety_tables',0],['new_safety_tables',2],['unresolved_claims',1],['reminder_holds',1],
  ['cancellation_reviews',1],['scenario_holds',1],['email_holds',1],['campaign_holds',1],['sending',1],['webhook_unresolved',1],['unresolved_claims',undefined]]){
  test('compatible policy rejects '+key+'='+value+' before writes',async()=>{
    const f=compatibleFixture({safety:{...compatibleClear(),[key]:value}});
    await assert.rejects(recover(f.api,PREVIOUS,options),/UNSAFE_PENDING_WORK/);
    assert.deepEqual(f.state.writes,[]);
  });
}
test('compatible recovery refuses checkpoint mismatch and changed live version',async()=>{
  const f=compatibleFixture();
  f.api.verifyCheckpoint=async()=>{throw Error('CHECKPOINT_SOURCE_UNVERIFIED');};
  await assert.rejects(recover(f.api,PREVIOUS,options),/CHECKPOINT_SOURCE_UNVERIFIED/);
  assert.deepEqual(f.state.writes,[]);
  const g=compatibleFixture({version:NEW});
  await assert.rejects(recover(g.api,PREVIOUS,options),/VERSION_CHANGED/);
  assert.deepEqual(g.state.writes,[]);
});
test('compatible lease fingerprint binds both checkpoint and mode; invalid mode/source refused',()=>{
  const {env}=context();
  const e={...env,RELEASE_MODE:'compatible',APPROVED_PREVIOUS_SHA:COMPATIBLE_BASELINE_SHA};
  assert.notEqual(leaseFingerprint(e),leaseFingerprint(env));
  assert.notEqual(leaseFingerprint(e),leaseFingerprint({...e,APPROVED_PREVIOUS_SHA:'c'.repeat(40)}));
  assert.throws(()=>leaseFingerprint({...e,RELEASE_MODE:'legacy'}),/INVALID_PREVIOUS_SOURCE/);
  assert.throws(()=>leaseFingerprint({...env,RELEASE_MODE:'compatible'}),/INVALID_PREVIOUS_SOURCE/);
  assert.throws(()=>leaseFingerprint({...env,RELEASE_MODE:'unknown'}),/INVALID_RELEASE_MODE/);
});
test('compatible API verifies version annotation and both ancestry relations via exact read-only endpoints',async()=>{
  const {env,config}=context();const e={...env,RELEASE_MODE:'compatible',APPROVED_PREVIOUS_SHA:COMPATIBLE_BASELINE_SHA};
  for(const fail of ['none','annotation','lineage','version','bad-schema']){
    const calls=[];
    const response=data=>new Response(JSON.stringify(data));
    const request=async(url,init)=>{
      calls.push({url,method:init.method});
      if(url.endsWith('/versions/'+PREVIOUS))return response({success:true,result:{
        id:fail==='version'?NEW:PREVIOUS,annotations:{'workers/message':'GitHub main '+(fail==='annotation'?'c'.repeat(40):e.APPROVED_PREVIOUS_SHA)}}});
      if(url.includes('/compare/')){
        const [base,head]=url.split('/compare/')[1].split('...');
        return response({status:fail==='lineage'?'diverged':base===head?'identical':'ahead',
          behind_by:fail==='lineage'?1:0,base_commit:{sha:base},merge_base_commit:{sha:base}});
      }
      if(url.endsWith('/query')){
        assert.equal(JSON.parse(init.body).sql,COMPATIBLE_SAFETY_SQL);
        return response({success:true,result:[{success:true,results:[fail==='bad-schema'?clear():compatibleClear()]}]});
      }
      throw Error('unexpected endpoint');
    };
    const api=createApi({env:e,config,request});
    if(fail==='none'||fail==='bad-schema'){
      await api.verifyCheckpoint(PREVIOUS);
      if(fail==='none')assert.ok(isSafeWork(await api.safety(),{mode:'compatible'}));
      else await assert.rejects(api.safety(),/D1_UNVERIFIED/);
      assert.equal(calls.filter(c=>c.url.includes('/compare/')).length,2);
    }else await assert.rejects(api.verifyCheckpoint(PREVIOUS),/CHECKPOINT_SOURCE_UNVERIFIED|SOURCE_LINEAGE_UNVERIFIED/);
    assert.ok(calls.every(c=>c.method==='GET'||c.url.endsWith('/query')));
  }
});
test('compatible SQL in isolated SQLite detects unresolved claims but permits confirmed history',async()=>{
  const {spawnSync}=await import('node:child_process');
  const python=`
import json, sqlite3, sys
db=sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE broadcasts(status TEXT, scheduled_at TEXT);
CREATE TABLE friend_scenarios(status TEXT);
CREATE TABLE friend_reminders(status TEXT);
CREATE TABLE email_campaigns(status TEXT);
CREATE TABLE email_flow_enrollments(status TEXT);
CREATE TABLE cron_execution_logs(status TEXT);
CREATE TABLE webhook_inbox(status TEXT);
CREATE TABLE loyalty_points(balance INTEGER, limited_balance INTEGER);
CREATE TABLE friend_reminder_delivery_claims(friend_reminder_id TEXT, reminder_step_id TEXT);
CREATE TABLE friend_reminder_deliveries(friend_reminder_id TEXT, reminder_step_id TEXT);
CREATE TABLE friend_reminder_delivery_holds(friend_reminder_id TEXT, reminder_step_id TEXT);
CREATE TABLE loyalty_cancellation_reviews(order_id TEXT);
INSERT INTO friend_reminder_delivery_claims VALUES ('a','one');
INSERT INTO friend_reminder_deliveries VALUES ('a','one');
""")
db.row_factory=sqlite3.Row
sql=sys.stdin.read()
print(json.dumps(dict(db.execute(sql).fetchone())))
db.executescript("""
INSERT INTO friend_reminder_delivery_claims VALUES ('a','two');
INSERT INTO friend_reminder_delivery_holds VALUES ('a','two');
INSERT INTO loyalty_cancellation_reviews VALUES ('order');
INSERT INTO friend_scenarios VALUES ('held');
INSERT INTO email_campaigns VALUES ('held');
INSERT INTO email_flow_enrollments VALUES ('held');
""")
print(json.dumps(dict(db.execute(sql).fetchone())))
db.execute("DROP TABLE friend_reminder_delivery_holds")
try:
 db.execute(sql)
except sqlite3.OperationalError:
 print("missing table rejected")
`;
  const result=spawnSync('python3',['-c',python],{input:COMPATIBLE_SAFETY_SQL,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const [before,after,missing]=result.stdout.trim().split('\n');
  assert.deepEqual(JSON.parse(before),compatibleClear());
  assert.deepEqual(JSON.parse(after),{...compatibleClear(),unresolved_claims:1,reminder_holds:1,cancellation_reviews:1,scenario_holds:1,email_holds:1,campaign_holds:1});
  assert.equal(missing,'missing table rejected');
});
