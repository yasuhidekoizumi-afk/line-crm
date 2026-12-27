import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createApi, validateContext, leaseFingerprint, isSafeWork, LEASE_SECONDS } from './recovery-lease.mjs';

const PATH = '.github/workflows/release-recovery-lease.yml';
const SHA = /^[0-9a-f]{40}$/i;
const MIN_REMAINING = 20 * 60; // Greater than the worst remaining deploy job duration.
const need = (condition, message) => { if (!condition) throw Error(message); };
const time = iso => typeof iso === 'string' ? Math.floor(Date.parse(iso)/1000) : NaN;

export async function verifyReleaseLease({env, request=fetch, now=()=>Math.floor(Date.now()/1000)}) {
  need(env.GITHUB_ACTIONS==='true' && env.GITHUB_EVENT_NAME==='workflow_dispatch' &&
     env.GITHUB_REF==='refs/heads/main' && env.GITHUB_RUN_ATTEMPT==='1', 'LEASE_MAIN_FIRST_ATTEMPT_ONLY');
  need(SHA.test(env.GITHUB_SHA??'') && env.APPROVED_SHA===env.GITHUB_SHA, 'LEASE_SOURCE_NOT_APPROVED');
  need(env.GITHUB_REPOSITORY==='yasuhidekoizumi-afk/line-crm' && env.GH_TOKEN, 'LEASE_CONTEXT_MISSING');
  const runId=env.RECOVERY_RUN_ID;
  need(/^[1-9][0-9]{0,15}$/.test(runId??'') && Number.isSafeInteger(Number(runId)), 'LEASE_RUN_ID_REQUIRED');
  const fingerprint=leaseFingerprint(env);
  const base='https://api.github.com/repos/'+env.GITHUB_REPOSITORY+'/actions/';
  async function json(path) {
    try {
      const r=await request(base+path,{method:'GET',redirect:'error',signal:AbortSignal.timeout(12000),
        headers:{Authorization:'Bearer '+env.GH_TOKEN,Accept:'application/json'}});
      need(r.ok,'LEASE_API_FAILED');
      return await r.json();
    } catch { throw Error('LEASE_API_FAILED'); }
  }
  const workflow=await json('workflows/release-recovery-lease.yml');
  need(workflow.path===PATH && workflow.state==='active' && Number.isSafeInteger(workflow.id),'LEASE_WORKFLOW_UNVERIFIED');
  const run=await json('runs/'+runId);
  need(run.id===Number(runId) && run.workflow_id===workflow.id && run.path===PATH &&
    run.head_sha===env.GITHUB_SHA && run.head_branch==='main' && run.event==='workflow_dispatch' &&
    run.run_attempt===1 && run.status==='in_progress' && run.conclusion===null,'LEASE_RUN_NOT_ACTIVE_OR_MISMATCHED');
  const list=await json('runs/'+runId+'/jobs?filter=latest&per_page=100');
  const jobs=list.jobs;
  need(Array.isArray(jobs)&&list.total_count===jobs.length&&[2,3].includes(jobs.length),'LEASE_JOBS_UNVERIFIED');
  const checks=jobs.filter(j=>j.name==='preflight');
  const waits=jobs.filter(j=>typeof j.name==='string'&&j.name.startsWith('lease-wait-'));
  const recoveries=jobs.filter(j=>j.name==='recover');
  need(checks.length===1&&waits.length===1&&checks.length+waits.length+recoveries.length===jobs.length&&recoveries.length<=1,
    'LEASE_JOB_IDENTITIES_UNVERIFIED');
  const pre=checks[0],wait=waits[0];
  need(pre.status==='completed'&&pre.conclusion==='success','LEASE_PREFLIGHT_NOT_SUCCESSFUL');
  need(wait.status==='in_progress'&&wait.conclusion===null&&wait.completed_at===null,'LEASE_WAIT_NOT_RUNNING');
  need(recoveries.every(j=>['queued','waiting','pending','requested'].includes(j.status)&&j.conclusion===null),
    'LEASE_RECOVERY_ALREADY_STARTED');
  const match=/^lease-wait-([0-9a-f]{64})-([0-9]{10})$/.exec(wait.name);
  need(match&&match[1]===fingerprint,'LEASE_PREVIOUS_VERSION_MISMATCH');
  const deadline=Number(match[2]), started=time(pre.started_at), ended=time(pre.completed_at),
    waitStarted=time(wait.started_at), runCreated=time(run.created_at), t=now();
  need([deadline,started,ended,waitStarted,runCreated,t].every(Number.isSafeInteger)&&
    runCreated<=started&&started<=ended&&ended<=waitStarted+2&&waitStarted<=t&&
    deadline>=started+LEASE_SECONDS-2&&deadline<=ended+LEASE_SECONDS+2&&deadline-t<=LEASE_SECONDS,
    'LEASE_TIME_UNVERIFIED');
  need(deadline-t>=MIN_REMAINING,'LEASE_INSUFFICIENT_TIME');
  return {deadline,remaining:deadline-t};
}
export async function verifyBeforeDeploy({env,config,request=fetch,now}) {
  const verified=validateContext({...env,CRM_PRODUCTION_CONFIG_JSON:JSON.stringify(config)},'preflight');
  const api=createApi({env,config:verified,request});
  // Fixed read-only query, no PII returned or displayed. Check the selected policy.
  // Check the live Worker and Cron again rather than relying on a previous step.
  need(await api.version()===env.APPROVED_PREVIOUS_VERSION,'LEASE_PREVIOUS_VERSION_CHANGED');
  await api.verifyCheckpoint(env.APPROVED_PREVIOUS_VERSION);
  need((await api.crons()).length===0&&await api.watchdog()==='disabled_manually','LEASE_SCHEDULERS_NOT_PAUSED');
  await api.noWatchdogRuns();
  const safety=await api.safety();
  need(isSafeWork(safety,{mode:api.mode}),'LEASE_UNSAFE_D1_WORK');
  return verifyReleaseLease({env,request,now});
}
if (process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const mode=process.argv[2];
    need(['lease','before-deploy'].includes(mode),'LEASE_MODE_INVALID');
    if(mode==='lease') await verifyReleaseLease({env:process.env});
    else {
      const config=JSON.parse(readFileSync(new URL('../../apps/worker/wrangler.json',import.meta.url),'utf8'));
      await verifyBeforeDeploy({env:process.env,config});
    }
    console.log('Independent active recovery lease verified. No production mutations performed by this check.');
  }catch(e){
    const label=/^[A-Z0-9_]+$/.test(e?.message??'')?e.message:'LEASE_UNVERIFIED';
    console.error('Release gate stopped: '+label+'. Do not deploy; inspect the independent recovery lease.');
    process.exitCode=1;
  }
}
