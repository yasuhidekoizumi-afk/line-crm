import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi, preflight, recover, ORIGINAL_CRONS } from './recovery-lease.mjs';

const TARGET = 'release-recovery-rehearsal-target.yml';
const ORIGINAL = 'scheduled-broadcast-watchdog.yml';
const LAB_PATTERN = /^crm-recovery-lab-[0-9]{1,18}-[0-9]{1,4}-[0-9a-f]{12}$/;
const INERT_SOURCE = "export default {fetch(){return new Response(null,{status:404});},scheduled(){}};";
const TEST_SAFETY = Object.freeze({
  due_or_invalid: 0, sending: 0, scenarios: 0, reminders: 0, email_campaigns: 0,
  email_flows: 0, running_cron: 0, webhook_unresolved: 0, negative_balances: 0, new_safety_tables: 0,
});
const labRequire = (condition, code) => { if (!condition) throw Error(code); };
const sameCrons = (a, b) => Array.isArray(a) && [...a].sort().join('\n') === [...b].sort().join('\n');

export function makeLabName(env, suffix = randomBytes(6).toString('hex')) {
  const name = 'crm-recovery-lab-' + env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT + '-' + suffix;
  labRequire(LAB_PATTERN.test(name), 'INVALID_LAB_NAME');
  return name;
}
export function validateRehearsalContext(env) {
  labRequire(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_REF === 'refs/heads/main' && env.LEASE_INTENT === 'rehearsal', 'LAB_MAIN_MANUAL_ONLY');
  labRequire(/^[0-9a-f]{40}$/i.test(env.GITHUB_SHA ?? '') &&
    env.APPROVED_SHA === env.GITHUB_SHA, 'LAB_UNAPPROVED_SOURCE');
  labRequire(env.GITHUB_REPOSITORY === 'yasuhidekoizumi-afk/line-crm' &&
    /^[0-9a-f]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? '') &&
    env.CLOUDFLARE_API_TOKEN && env.GH_TOKEN, 'LAB_MISSING_CONTEXT');
  labRequire(!env.CRM_PRODUCTION_CONFIG_JSON, 'LAB_PRODUCTION_CONFIG_FORBIDDEN');
}

// The adapter translates ONLY the original watchdog method paths to the fixed
// dummy workflow. All other URLs (including every production Worker/D1 route,
// live watchdog writes, and production deploy workflow reads) are denied.
export function labEndpoints(env, name, request = fetch) {
  labRequire(LAB_PATTERN.test(name), 'INVALID_LAB_NAME');
  labRequire(/^[0-9a-f]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? '') &&
    env.GITHUB_REPOSITORY === 'yasuhidekoizumi-afk/line-crm', 'LAB_MISSING_CONTEXT');
  const script = 'https://api.cloudflare.com/client/v4/accounts/' + env.CLOUDFLARE_ACCOUNT_ID +
    '/workers/scripts/' + name;
  const workflows = 'https://api.github.com/repos/' + env.GITHUB_REPOSITORY + '/actions/workflows/';
  const original = workflows + ORIGINAL;
  const dummy = workflows + TARGET;
  async function guarded(url, init) {
    labRequire(init?.redirect === 'error', 'LAB_REDIRECT_FORBIDDEN');
    const method = init.method;
    if ((url === script + '/deployments' && method === 'GET') ||
        (url === script + '/schedules' && ['GET','PUT'].includes(method))) {
      return request(url, init);
    }
    if (url === original && method === 'GET') return request(dummy, init);
    if (url === original + '/enable' && method === 'PUT') return request(dummy + '/enable', init);
    const allowedStatuses = ['queued','in_progress','requested','waiting','pending'];
    for (const status of allowedStatuses) {
      const query = '/runs?per_page=1&status=' + status;
      if (url === original + query && method === 'GET') return request(dummy + query, init);
    }
    throw Error('LAB_ENDPOINT_FORBIDDEN');
  }

  async function direct(url, token, method, body, stage, {absent = false, noContent = false} = {}) {
    // These URLs are exclusively constructed in the fixed lab methods below.
    let res;
    try {
      res = await request(url, {method, redirect:'error', signal: AbortSignal.timeout(12000),
        headers:{Authorization:'Bearer ' + token, Accept:'application/json',
          ...(body !== undefined && !(body instanceof FormData) ? {'Content-Type':'application/json'} : {})},
        ...(body !== undefined ? {body: body instanceof FormData ? body : JSON.stringify(body)} : {})});
      if (absent && res.status === 404) return null;
      labRequire(res.ok, stage);
      if (noContent) return true;
      return await res.json();
    } catch { throw Error(stage); }
  }
  const cf = (suffix, method, body, stage, options) => direct(script+suffix, env.CLOUDFLARE_API_TOKEN, method, body, stage, options);
  async function settings() {
    const d = await cf('/settings','GET',undefined,'LAB_SETTINGS_FAILED',{absent:true});
    if (d === null) return null;
    labRequire(d.success === true && Array.isArray(d.result?.bindings), 'LAB_SETTINGS_UNVERIFIED');
    return d.result;
  }
  async function owned() {
    const s = await settings();
    labRequire(s && s.bindings.length === 0 && s.annotations?.['workers/tag'] === name, 'LAB_OWNERSHIP_UNVERIFIED');
  }
  const raw = createApi({env, config:{name,account_id:env.CLOUDFLARE_ACCOUNT_ID}, request:guarded});
  return {
    guarded, raw,
    async absent() { return (await settings()) === null; },
    owned,
    async upload() {
      const body = new FormData();
      body.set('metadata', new Blob([JSON.stringify({main_module:'index.mjs',bindings:[],
        compatibility_date:'2024-12-01',annotations:{'workers/tag':name,'workers/message':'Isolated inert recovery rehearsal'}})],
        {type:'application/json'}), 'metadata.json');
      body.set('index.mjs',new Blob([INERT_SOURCE],{type:'application/javascript+module'}),'index.mjs');
      const d = await cf('','PUT',body,'LAB_UPLOAD_FAILED');
      labRequire(d.success === true,'LAB_UPLOAD_UNVERIFIED');
    },
    async disablePublic() {
      const d=await cf('/subdomain','POST',{enabled:false,previews_enabled:false},'LAB_SUBDOMAIN_WRITE_FAILED');
      labRequire(d.success===true,'LAB_SUBDOMAIN_WRITE_UNVERIFIED');
      const v=await cf('/subdomain','GET',undefined,'LAB_SUBDOMAIN_READ_FAILED');
      labRequire(v.success===true && v.result?.enabled===false && v.result?.previews_enabled===false,'LAB_PUBLIC_URL_PRESENT');
    },
    async clear() {
      const d=await cf('/schedules','PUT',[],'LAB_CRON_CLEAR_FAILED');
      labRequire(d.success===true && (await raw.crons()).length===0,'LAB_CRON_CLEAR_UNVERIFIED');
    },
    async remove() {
      await cf('','DELETE',undefined,'LAB_DELETE_FAILED',{noContent:true});
      labRequire(await this.absent(),'LAB_DELETE_UNVERIFIED');
    },
    async dummyState() {
      const d=await direct(dummy,env.GH_TOKEN,'GET',undefined,'LAB_DUMMY_READ_FAILED');
      labRequire(d.path === '.github/workflows/' + TARGET && d.name === 'Recovery Rehearsal Target' &&
        ['active','disabled_manually'].includes(d.state),'LAB_DUMMY_UNVERIFIED');
      return d.state;
    },
    async disableDummy() {
      await direct(dummy+'/disable',env.GH_TOKEN,'PUT',undefined,'LAB_DUMMY_DISABLE_FAILED',{noContent:true});
      labRequire(await this.dummyState()==='disabled_manually','LAB_DUMMY_DISABLE_UNVERIFIED');
    },
  };
}

// No customer DB is bound or queried. The genuine production D1 read already
// passed in the separate preflight job. Version and Cron reads, Cron writes,
// dummy watchdog reads/writes and run listing use the real APIs.
export async function runRehearsal(env, {request=fetch, name=makeLabName(env),
  wait=ms=>new Promise(r=>setTimeout(r,ms)), now=()=>Math.floor(Date.now()/1000)}={}) {
  validateRehearsalContext(env);
  const lab=labEndpoints(env,name,request);
  const api=lab.raw;
  let uploaded=false, dummyTouched=false, version, failure, cleanupFailed=false;
  console.log('Isolated rehearsal Worker: ' + name);
  try {
    labRequire(await lab.absent(),'LAB_ALREADY_EXISTS');
    labRequire(await lab.dummyState()==='active','LAB_DUMMY_NOT_ACTIVE');
    await api.noWatchdogRuns();
    uploaded=true; // If the response is ambiguous, inspect isolated target for cleanup.
    await lab.upload();
    await lab.owned();
    await lab.disablePublic();
    version=await api.version();
    labRequire((await api.crons()).length===0,'LAB_INITIAL_CRON_NOT_EMPTY');
    const isolatedApi={...api,
      noDeployments:async()=>{await lab.owned();labRequire(await api.version()===version,'LAB_VERSION_CHANGED');},
      safety:async()=>({...TEST_SAFETY}),
    };
    // Establish the same three Cron expressions on the inert Worker, then pause.
    await api.restoreCrons();
    await preflight(isolatedApi,version);
    dummyTouched=true;
    await lab.disableDummy();
    await lab.clear();
    labRequire(await api.watchdog()==='disabled_manually' && (await api.crons()).length===0,'LAB_PAUSE_UNVERIFIED');
    const deadline=now()+2;
    await wait(3000);
    labRequire(await recover(isolatedApi,version,{deadline,now})==='RESTORED','LAB_RESTORE_NOT_PERFORMED');
    labRequire(sameCrons(await api.crons(),ORIGINAL_CRONS) && await lab.dummyState()==='active','LAB_RESTORE_UNVERIFIED');
    labRequire(await recover(isolatedApi,version,{deadline,now})==='ALREADY_NORMAL','LAB_IDEMPOTENCE_FAILED');
    console.log('Isolated real Cron and watchdog recovery verified; repeated recovery was a no-op.');
  } catch(e) { failure=e; }
  finally {
    // Restore dummy only if this run attempted to disable it. No live watchdog call.
    if (dummyTouched) {
      try {
        if (await lab.dummyState()==='disabled_manually') await api.enableWatchdog();
        labRequire(await lab.dummyState()==='active','LAB_DUMMY_CLEANUP_UNVERIFIED');
      } catch { cleanupFailed=true; }
    }
    if (uploaded) {
      try {
        if (!(await lab.absent())) {
          await lab.owned(); // Refuse cleanup for any unexpected bindings/tag/version.
          if (version) labRequire(await api.version()===version,'LAB_VERSION_CHANGED');
          await lab.clear();
          await lab.remove();
        }
      } catch { cleanupFailed=true; }
    }
  }
  labRequire(!cleanupFailed,'LAB_CLEANUP_FAILED');
  if (failure) throw failure;
  console.log('Isolated Worker removed and dummy watchdog active.');
  return 'PASSED';
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runRehearsal(process.env); }
  catch(e) {
    const label=/^[A-Z0-9_]+$/.test(e?.message??'') ? e.message : 'LAB_UNVERIFIED_FAILURE';
    console.error('Isolated rehearsal stopped: ' + label + '. Do not arm production recovery.');
    process.exitCode=1;
  }
}
