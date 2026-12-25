import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLabName, validateRehearsalContext, labEndpoints, runRehearsal } from './recovery-rehearsal.mjs';
import { ORIGINAL_CRONS } from './recovery-lease.mjs';

const name='crm-recovery-lab-1234-1-aabbccddeeff';
const version='11111111-1111-4111-8111-111111111111';
const env={GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',
  LEASE_INTENT:'rehearsal',GITHUB_SHA:'b'.repeat(40),APPROVED_SHA:'b'.repeat(40),
  GITHUB_REPOSITORY:'yasuhidekoizumi-afk/line-crm',GITHUB_RUN_ID:'1234',GITHUB_RUN_ATTEMPT:'1',
  CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-cf',GH_TOKEN:'synthetic-gh'};
const cf='https://api.cloudflare.com/client/v4/accounts/'+env.CLOUDFLARE_ACCOUNT_ID+'/workers/scripts/'+name;
const gh='https://api.github.com/repos/'+env.GITHUB_REPOSITORY+'/actions/workflows/';
const dummy=gh+'release-recovery-rehearsal-target.yml';
const original=gh+'scheduled-broadcast-watchdog.yml';
const json=(data,status=200)=>new Response(JSON.stringify(data),{status});
const ok=result=>json({success:true,result});
const noContent=()=>new Response(null,{status:204});
function fixture({preexisting=false,failRestore=false,failEnable=false,foreignOwner=false}={}) {
  const state={exists:preexisting, crons:[], active:true, public:true, calls:[], restoreCount:0, enableCount:0};
  const req = async(url,init)=>{
    assert.equal(init.redirect,'error');
    state.calls.push({url,method:init.method});
    const {method}=init;
    const body=()=>JSON.parse(init.body);
    if(url===cf+'/settings' && method==='GET') {
      if(!state.exists)return json({},404);
      return ok({bindings:[],annotations:{'workers/tag':foreignOwner?'foreign':name}});
    }
    if(url===cf && method==='PUT') {
      assert.equal(state.exists,false);
      assert.ok(init.body instanceof FormData);
      const meta=JSON.parse(await init.body.get('metadata').text());
      assert.equal(meta.main_module,'index.mjs');assert.deepEqual(meta.bindings,[]);
      assert.equal(meta.annotations['workers/tag'],name);
      assert.equal(await init.body.get('index.mjs').text(),'export default {fetch(){return new Response(null,{status:404});},scheduled(){}};');
      state.exists=true;return ok({});
    }
    if(url===cf && method==='DELETE') {assert.ok(state.exists);assert.deepEqual(state.crons,[]);state.exists=false;return ok(null);}
    if(url===cf+'/subdomain'&&method==='POST') {assert.deepEqual(body(),{enabled:false,previews_enabled:false});state.public=false;return ok({});}
    if(url===cf+'/subdomain'&&method==='GET')return ok({enabled:state.public,previews_enabled:state.public});
    if(url===cf+'/deployments'&&method==='GET')return ok({deployments:[{versions:[{percentage:100,version_id:version}]}]});
    if(url===cf+'/schedules'&&method==='GET')return ok({schedules:state.crons.map(cron=>({cron}))});
    if(url===cf+'/schedules'&&method==='PUT'){
      const crons=body().map(v=>v.cron);
      if(crons.length){
        assert.deepEqual(crons,ORIGINAL_CRONS);
        state.restoreCount++;
        if(failRestore&&state.restoreCount===2)return json({},403);
      }
      state.crons=crons;return ok({schedules:crons.map(cron=>({cron}))});
    }
    if(url===dummy&&method==='GET')return json({path:'.github/workflows/release-recovery-rehearsal-target.yml',name:'Recovery Rehearsal Target',state:state.active?'active':'disabled_manually'});
    if(url.startsWith(dummy+'/runs?')&&method==='GET')return json({total_count:0,workflow_runs:[]});
    if(url===dummy+'/disable'&&method==='PUT'){state.active=false;return noContent();}
    if(url===dummy+'/enable'&&method==='PUT'){
      state.enableCount++;
      if(failEnable&&state.enableCount===1)return json({},403);
      state.active=true;return noContent();
    }
    assert.fail('Unexpected API endpoint or method');
  };
  let clock=1000;
  return {state,opts:{name,request:req,now:()=>clock,wait:async()=>{clock+=3;}}};
}

test('rehearsal context requires exact main SHA, manual mode, and no production config',()=>{
  assert.equal(makeLabName(env,'aabbccddeeff'),name);
  validateRehearsalContext(env);
  for(const changes of [{GITHUB_REF:'refs/heads/test'},{APPROVED_SHA:'c'.repeat(40)},
    {LEASE_INTENT:'arm'},{GITHUB_REPOSITORY:'other/repo'},{CRM_PRODUCTION_CONFIG_JSON:'{}'}]){
    assert.throws(()=>validateRehearsalContext({...env,...changes}),/^Error: LAB_/);
  }
  assert.throws(()=>labEndpoints(env,'oryzae-line-crm'),/INVALID_LAB_NAME/);
});
test('adapter maps only the exact watchdog paths; rejects all production Worker and D1 requests',async()=>{
  const seen=[];
  const request=async(url,init)=>{seen.push({url,method:init.method});return noContent();};
  const lab=labEndpoints(env,name,request);
  await lab.guarded(original+'/enable',{method:'PUT',redirect:'error'});
  assert.deepEqual(seen,[{url:dummy+'/enable',method:'PUT'}]);
  for(const [url,method] of [
    [original+'/disable','PUT'],[original+'/enable?x=1','PUT'],
    [original,'DELETE'],[cf.replace(name,'oryzae-line-crm')+'/schedules','PUT'],
    [cf.replace('/workers/scripts/'+name,'/d1/database/synthetic/query'),'POST'],
    [gh+'deploy-worker.yml/runs?per_page=1&status=queued','GET'],
    [cf+'/settings','GET'],[cf+'/schedules','DELETE']]){
    await assert.rejects(lab.guarded(url,{method,redirect:'error'}),/LAB_ENDPOINT_FORBIDDEN/);
  }
  await assert.rejects(lab.guarded(cf+'/schedules',{method:'GET',redirect:'follow'}),/LAB_REDIRECT_FORBIDDEN/);
  assert.equal(seen.length,1);
});
test('actual recovery logic restores lab Cron and dummy workflow, then cleanup removes inert Worker',async()=>{
  const {state,opts}=fixture();
  assert.equal(await runRehearsal(env,opts),'PASSED');
  assert.equal(state.exists,false);assert.equal(state.active,true);assert.equal(state.public,false);
  assert.deepEqual(state.crons,[]);assert.equal(state.restoreCount,2);assert.equal(state.enableCount,1);
  assert.ok(state.calls.every(c=>c.url===cf||c.url.startsWith(cf+'/')||c.url===dummy||c.url.startsWith(dummy+'/')));
});
test('pre-existing lab Worker is never overwritten or deleted',async()=>{
  const {state,opts}=fixture({preexisting:true});
  await assert.rejects(runRehearsal(env,opts),/LAB_ALREADY_EXISTS/);
  assert.ok(state.calls.every(c=>c.method==='GET'));
  assert.equal(state.exists,true);
});
test('ambiguous restore failure still clears and removes owned lab, restores dummy workflow',async()=>{
  const {state,opts}=fixture({failRestore:true});
  await assert.rejects(runRehearsal(env,opts),/CRON_RESTORE_UNVERIFIED/);
  assert.equal(state.exists,false);assert.equal(state.active,true);
});
test('failed watchdog enable reports failure and cleanup retries dummy only',async()=>{
  const {state,opts}=fixture({failEnable:true});
  await assert.rejects(runRehearsal(env,opts),/WATCHDOG_RESTORE_UNVERIFIED/);
  assert.equal(state.exists,false);assert.equal(state.active,true);assert.equal(state.enableCount,2);
});
test('unexpected ownership marker prevents writes other than initial unique upload; never deletes',async()=>{
  const {state,opts}=fixture({foreignOwner:true});
  await assert.rejects(runRehearsal(env,opts),/LAB_CLEANUP_FAILED/);
  assert.ok(state.calls.filter(c=>c.method!=='GET').every(c=>c.url===cf&&c.method==='PUT'));
});
