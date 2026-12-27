import test from 'node:test';
import assert from 'node:assert/strict';
import { versionFingerprint, leaseFingerprint, COMPATIBLE_BASELINE_SHA } from './recovery-lease.mjs';
import { verifyReleaseLease, verifyBeforeDeploy } from './verify-release-lease.mjs';

const sha='b'.repeat(40), prior='11111111-1111-4111-8111-111111111111';
const t=1798167000;
const repo='yasuhidekoizumi-afk/line-crm', id=51710000000;
const path='.github/workflows/release-recovery-lease.yml';
const config={name:'oryzae-line-crm',account_id:'a'.repeat(32),d1_databases:[{binding:'DB',database_id:'33333333-3333-4333-8333-333333333333'}]};
const env={GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',
 GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:sha,APPROVED_SHA:sha,APPROVED_PREVIOUS_VERSION:prior,
 GITHUB_REPOSITORY:repo,RECOVERY_RUN_ID:String(id),GH_TOKEN:'dummy-gh',CLOUDFLARE_API_TOKEN:'dummy-cf',
 CLOUDFLARE_ACCOUNT_ID:config.account_id};
const safety={due_or_invalid:0,sending:0,scenarios:0,reminders:0,email_campaigns:0,email_flows:0,
 running_cron:0,webhook_unresolved:0,negative_balances:0,new_safety_tables:0};
const iso=s=>new Date(s*1000).toISOString();
const json=(body,status=200)=>new Response(JSON.stringify(body),{status});
function fixture({deadline=t+1800,run={},wait={},pre={},jobTransform=x=>x,workflow={},safetyRow=safety,
 version=prior,crons=[],watchdog='disabled_manually',error=false}={}) {
 const start=deadline-3600-4, end=start+8, calls=[];
 const request=async(url,init)=>{
   calls.push({url,method:init.method,body:init.body});
   assert.equal(init.redirect,'error');
   if(error)return json({},403);
   if(url.endsWith('/workflows/release-recovery-lease.yml'))
     return json({id:123,path,state:'active',...workflow});
   if(url.endsWith('/runs/'+id))
     return json({id,workflow_id:123,path,head_sha:sha,head_branch:'main',event:'workflow_dispatch',
       run_attempt:1,status:'in_progress',conclusion:null,created_at:iso(start-3),...run});
   if(url.endsWith('/runs/'+id+'/jobs?filter=latest&per_page=100')){
     const jobs=jobTransform([
       {name:'preflight',status:'completed',conclusion:'success',started_at:iso(start),completed_at:iso(end),...pre},
       {name:'lease-wait-'+versionFingerprint(prior)+'-'+deadline,status:'in_progress',conclusion:null,
        started_at:iso(end),completed_at:null,...wait},
     ]);return json({total_count:jobs.length,jobs});
   }
   if(url.endsWith('/query')){
     assert.equal(init.method,'POST');assert.match(JSON.parse(init.body).sql,/^SELECT/);
     return json({success:true,result:[{success:true,results:[safetyRow]}]});
   }
   if(url.endsWith('/deployments'))return json({success:true,result:{deployments:[{versions:[{version_id:version,percentage:100}]}]}});
   if(url.endsWith('/schedules'))return json({success:true,result:{schedules:crons.map(cron=>({cron}))}});
   if(url.endsWith('/scheduled-broadcast-watchdog.yml'))return json({state:watchdog});
   if(url.includes('/scheduled-broadcast-watchdog.yml/runs?'))return json({total_count:0,workflow_runs:[]});
   assert.fail('Unexpected endpoint');
 };
 return {request,calls,now:()=>t};
}
test('accept only active first attempt on exact reviewed SHA with matching previous version and adequate lease',async()=>{
 const f=fixture();
 assert.deepEqual(await verifyReleaseLease({env,...f}),{deadline:t+1800,remaining:1800});
 assert.ok(f.calls.every(c=>c.method==='GET'));
});
test('version fingerprint accepts only full UUID and normalizes case',()=>{
 assert.equal(versionFingerprint('ABCDEF00-1111-4111-8111-111111111111'),versionFingerprint('abcdef00-1111-4111-8111-111111111111'));
 assert.throws(()=>versionFingerprint('2b2a3d8c'),/PREVIOUS_VERSION_REQUIRED/);
});
for(const [label,options] of [
 ['wrong SHA',{run:{head_sha:'c'.repeat(40)}}],['wrong workflow',{run:{path:'.github/workflows/other.yml'}}],
 ['disabled workflow',{workflow:{state:'disabled_manually'}}],['prior run attempt',{run:{run_attempt:2}}],
 ['finished lease',{run:{status:'completed',conclusion:'success'}}],['failed preflight',{pre:{conclusion:'failure'}}],
 ['queued wait',{wait:{status:'queued'}}],['skipped rehearsal wait',{wait:{name:'wait',status:'completed',conclusion:'skipped'}}],
 ['wrong previous version',{wait:{name:'lease-wait-'+'0'.repeat(64)+'-'+(t+1800)}}],
 ['insufficient time',{deadline:t+1199}],['expired time',{deadline:t-1}],['forged long remaining',{deadline:t+3601}],
 ['future wait',{wait:{started_at:iso(t+30)}}],['bad time',{pre:{started_at:'broken'}}],
 ['recover started',{jobTransform:jobs=>[...jobs,{name:'recover',status:'in_progress',conclusion:null}]}],
 ['unknown job',{jobTransform:jobs=>[...jobs,{name:'other',status:'queued',conclusion:null}]}],
 ['duplicate wait',{jobTransform:jobs=>[...jobs,jobs[1]]}],['API error',{error:true}],
])test('reject '+label,async()=>assert.rejects(verifyReleaseLease({env,...fixture(options)}),/^Error: LEASE_/));
test('reject nonmain, re-run deployment, bad run id and mismatched approved sha before API calls',async()=>{
 for(const changes of [{GITHUB_REF:'refs/heads/test'},{GITHUB_RUN_ATTEMPT:'2'},{RECOVERY_RUN_ID:'../x'},{APPROVED_SHA:'c'.repeat(40)}]){
  const f=fixture();await assert.rejects(verifyReleaseLease({env:{...env,...changes},...f}));assert.deepEqual(f.calls,[]);
 }
});
test('immediate pre-deploy uses only GET and one fixed SELECT, validates current pause and lease',async()=>{
 const f=fixture();
 assert.equal((await verifyBeforeDeploy({env,config,...f})).remaining,1800);
 assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
 assert.ok(f.calls.every(c=>c.method==='GET'||c.url.endsWith('/query')));
});
for(const [label,opts] of [['nonzero D1 counts',{safetyRow:{...safety,sending:1}}],
 ['different active Worker',{version:'22222222-2222-4222-8222-222222222222'}],
 ['active Cron',{crons:['* * * * *']}],['active watchdog',{watchdog:'active'}]]) {
 test('reject '+label+' before deploy',async()=>assert.rejects(verifyBeforeDeploy({env,config,...fixture(opts)}),/^Error: LEASE_/));
}
test('reject a nonproduction Worker name before any D1 read',async()=>{
 const f=fixture();
 await assert.rejects(verifyBeforeDeploy({env,config:{...config,name:'oryzae-line-crm-test'},...f}),/INVALID_PRODUCTION_TARGET/);
 assert.deepEqual(f.calls,[]);
});

const compatibleEnv={...env,RELEASE_MODE:'compatible',APPROVED_PREVIOUS_SHA:COMPATIBLE_BASELINE_SHA};
const compatibleSafety={...safety,new_safety_tables:3,unresolved_claims:0,reminder_holds:0,cancellation_reviews:0,scenario_holds:0,email_holds:0,campaign_holds:0};
function compatibleVerifier(options={}){
 const f=fixture({wait:{name:'lease-wait-'+leaseFingerprint(compatibleEnv)+'-'+(t+1800)},safetyRow:compatibleSafety,...options});
 const request=async(url,init)=>{
   if(url.endsWith('/versions/'+prior))return json({success:true,result:{id:prior,annotations:{'workers/message':'GitHub main '+COMPATIBLE_BASELINE_SHA}}});
   if(url.includes('/compare/')){
     const [base,head]=url.split('/compare/')[1].split('...');
     return json({status:base===head?'identical':'ahead',behind_by:0,base_commit:{sha:base},merge_base_commit:{sha:base}});
   }
   return f.request(url,init);
 };
 return {...f,request};
}
test('compatible deploy verifies same checkpoint and required safety tables',async()=>{
 assert.equal((await verifyBeforeDeploy({env:compatibleEnv,config,...compatibleVerifier()})).remaining,1800);
});
test('compatible deploy rejects legacy lease even with same Worker UUID',async()=>{
 await assert.rejects(verifyReleaseLease({env:compatibleEnv,...fixture()}),/LEASE_PREVIOUS_VERSION_MISMATCH/);
 await assert.rejects(verifyReleaseLease({env,...compatibleVerifier()}),/LEASE_PREVIOUS_VERSION_MISMATCH/);
});
test('compatible deploy rejects unresolved claim or review or hold',async()=>{
 for(const key of ['unresolved_claims','cancellation_reviews','reminder_holds','email_holds','campaign_holds','scenario_holds']){
   await assert.rejects(verifyBeforeDeploy({env:compatibleEnv,config,...compatibleVerifier({safetyRow:{...compatibleSafety,[key]:1}})}),/LEASE_UNSAFE_D1_WORK/);
 }
});
