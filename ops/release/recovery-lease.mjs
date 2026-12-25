import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{40}$/i;
export function versionFingerprint(version) {
  if (!VERSION.test(version ?? '')) throw new Error('PREVIOUS_VERSION_REQUIRED');
  return createHash('sha256').update(version.toLowerCase(), 'utf8').digest('hex');
}
export const ORIGINAL_CRONS = Object.freeze(['* * * * *', '0 * * * *', '0 0 * * *']);
export const LEASE_SECONDS = 60 * 60;
const WATCHDOG = 'scheduled-broadcast-watchdog.yml';
const DEPLOY_WORKFLOWS = ['deploy-worker.yml', 'deploy-admin.yml'];
const ACTIVE_STATES = ['queued', 'in_progress', 'requested', 'waiting', 'pending'];
const SAFETY_KEYS = ['due_or_invalid', 'sending', 'scenarios', 'reminders', 'email_campaigns',
  'email_flows', 'running_cron', 'webhook_unresolved', 'negative_balances', 'new_safety_tables'];

// Fixed aggregate, no PII, no parameters from an operator, and no D1 mutation.
export const SAFETY_SQL = `SELECT
 (SELECT COUNT(*) FROM broadcasts WHERE status='scheduled' AND (scheduled_at IS NULL OR julianday(scheduled_at) IS NULL OR julianday(scheduled_at)<=julianday('now'))) AS due_or_invalid,
 (SELECT COUNT(*) FROM broadcasts WHERE status='sending') AS sending,
 (SELECT COUNT(*) FROM friend_scenarios WHERE status IN ('active','paused')) AS scenarios,
 (SELECT COUNT(*) FROM friend_reminders WHERE status='active') AS reminders,
 (SELECT COUNT(*) FROM email_campaigns WHERE status IN ('scheduled','sending')) AS email_campaigns,
 (SELECT COUNT(*) FROM email_flow_enrollments WHERE status='active') AS email_flows,
 (SELECT COUNT(*) FROM cron_execution_logs WHERE status='running') AS running_cron,
 (SELECT COUNT(*) FROM webhook_inbox WHERE status IN ('pending','processing','failed')) AS webhook_unresolved,
 (SELECT COUNT(*) FROM loyalty_points WHERE balance<0 OR limited_balance<0) AS negative_balances,
 (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('friend_reminder_delivery_claims','friend_reminder_delivery_holds','loyalty_cancellation_reviews')) AS new_safety_tables;`;

function require(condition, code) {
  if (!condition) throw new Error(code);
}
const equalCrons = (a, b = ORIGINAL_CRONS) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

export function validateContext(env, mode) {
  require(['preflight', 'recover'].includes(mode), 'INVALID_MODE');
  require(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_REF === 'refs/heads/main', 'MAIN_MANUAL_ONLY');
  require(SHA.test(env.GITHUB_SHA ?? '') && env.APPROVED_SHA === env.GITHUB_SHA, 'SOURCE_NOT_APPROVED');
  require(VERSION.test(env.APPROVED_PREVIOUS_VERSION ?? ''), 'PREVIOUS_VERSION_REQUIRED');
  require(/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') &&
    env.GH_TOKEN && env.CLOUDFLARE_API_TOKEN && /^[0-9a-f]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? ''), 'MISSING_CONTEXT');
  let config;
  try { config = JSON.parse(env.CRM_PRODUCTION_CONFIG_JSON ?? ''); }
  catch { throw new Error('INVALID_PRIVATE_CONFIG'); }
  // Diagnose only fixed predicate names; never emit configuration values.
  const targetChecks = [
    ['WORKER_NAME', config?.name === 'oryzae-line-crm'],
    ['ACCOUNT_MATCH', config?.account_id === env.CLOUDFLARE_ACCOUNT_ID],
    ['NO_ENV', !config?.env],
    ['D1_COUNT', config?.d1_databases?.length === 1],
    ['D1_BINDING', config?.d1_databases?.[0]?.binding === 'DB'],
    ['D1_ID_FORMAT', VERSION.test(config?.d1_databases?.[0]?.database_id ?? '')],
    ['D1_NOT_PLACEHOLDER', config?.d1_databases?.[0]?.database_id !== '00000000-0000-4000-8000-000000000001'],
  ];
  const failures = targetChecks.filter(([, ok]) => !ok).map(([label]) => label);
  require(failures.length === 0, 'INVALID_PRODUCTION_TARGET_' + failures.join('_'));
  return config;
}

export function createApi({env, config, request = fetch}) {
  const cf = 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(config.account_id);
  const cfScript = cf + '/workers/scripts/' + encodeURIComponent(config.name);
  const gh = 'https://api.github.com/repos/' + env.GITHUB_REPOSITORY + '/actions/workflows/';
  async function call(url, token, method, body, noContent = false, stage = 'UNKNOWN') {
    let res;
    try {
      res = await request(url, {
        method, redirect: 'error',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', ...(body === undefined ? {} : {'Content-Type':'application/json'}) },
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
        signal: AbortSignal.timeout(12000),
      });
      require(res.ok, 'UPSTREAM_API_FAILED');
      if (noContent) return;
      return await res.json();
    } catch { throw new Error('UPSTREAM_API_FAILED_' + stage); }
  }
  const cloud = (path, method = 'GET', body) => call(path, env.CLOUDFLARE_API_TOKEN, method, body, false,
    path.endsWith('/deployments') ? 'CF_DEPLOYMENTS' : path.endsWith('/schedules') ? 'CF_SCHEDULES' : 'CF_D1_QUERY');
  const github = (path, method = 'GET', noContent = false) => call(gh + path, env.GH_TOKEN, method, undefined, noContent,
    path.includes('/runs?') ? 'GH_RUNS' : path.endsWith('/enable') ? 'GH_ENABLE' : 'GH_WATCHDOG');
  return {
    async version() {
      const d = await cloud(cfScript + '/deployments');
      const v = d.result?.deployments?.[0]?.versions;
      require(d.success === true && Array.isArray(v) && v.length === 1 &&
        v[0].percentage === 100 && VERSION.test(v[0].version_id), 'VERSION_UNVERIFIED');
      return v[0].version_id;
    },
    async crons() {
      const d = await cloud(cfScript + '/schedules');
      const s = d.result?.schedules;
      require(d.success === true && Array.isArray(s) && s.every(v => typeof v?.cron === 'string'), 'CRON_UNVERIFIED');
      return s.map(v => v.cron);
    },
    async watchdog() {
      const d = await github(WATCHDOG);
      require(d.state === 'active' || d.state === 'disabled_manually', 'WATCHDOG_UNVERIFIED');
      return d.state;
    },
    async noDeployments() {
      for (const workflow of DEPLOY_WORKFLOWS) {
        for (const status of ACTIVE_STATES) {
          const d = await github(workflow + '/runs?per_page=1&status=' + status);
          require(d.total_count === 0 && Array.isArray(d.workflow_runs) && d.workflow_runs.length === 0, 'DEPLOYMENT_NOT_DRAINED');
        }
      }
    },
    async noWatchdogRuns() {
      for (const status of ACTIVE_STATES) {
        const d = await github(WATCHDOG + '/runs?per_page=1&status=' + status);
        require(d.total_count === 0 && Array.isArray(d.workflow_runs) && d.workflow_runs.length === 0, 'WATCHDOG_NOT_DRAINED');
      }
    },
    async safety() {
      const data = await cloud(cf + '/d1/database/' + encodeURIComponent(config.d1_databases[0].database_id) + '/query', 'POST', {sql: SAFETY_SQL});
      const result = data.result;
      require(data.success === true && Array.isArray(result) && result.length === 1 &&
        result[0].success === true && Array.isArray(result[0].results) && result[0].results.length === 1, 'D1_UNVERIFIED');
      const row = result[0].results[0];
      require(SAFETY_KEYS.every(key => Number.isSafeInteger(row?.[key]) && row[key] >= 0), 'D1_UNVERIFIED');
      return row;
    },
    async restoreCrons() {
      const d = await cloud(cfScript + '/schedules', 'PUT', ORIGINAL_CRONS.map(cron => ({cron})));
      require(d.success === true, 'CRON_WRITE_UNVERIFIED');
    },
    async enableWatchdog() {
      await github(WATCHDOG + '/enable', 'PUT', true);
    },
  };
}

async function sameVersion(api, expected) {
  require(await api.version() === expected, 'VERSION_CHANGED_NO_AUTO_RECOVERY');
}
async function safeWork(api, {allowRunningCron}) {
  const state = await api.safety();
  require(SAFETY_KEYS.every(k => (allowRunningCron && k === 'running_cron') || state[k] === 0), 'UNSAFE_PENDING_WORK_NO_AUTO_RECOVERY');
}
function requireKnownSubset(crons) {
  require(Array.isArray(crons) && new Set(crons).size === crons.length &&
    crons.every(cron => ORIGINAL_CRONS.includes(cron)), 'CRON_CHANGED_EXTERNALLY');
}

// Baseline only; deliberately does not stop the schedulers.
export async function preflight(api, previous) {
  await sameVersion(api, previous);
  require(equalCrons(await api.crons()), 'BASELINE_CRON_NOT_NORMAL');
  require(await api.watchdog() === 'active', 'BASELINE_WATCHDOG_NOT_NORMAL');
  await api.noDeployments();
  await safeWork(api, {allowRunningCron: true});
  return 'READY';
}

// Called by the independent hosted runner after the lease expires. Restore only
// the exact recorded baseline on the exact legacy Worker. Never roll back code,
// restore D1, send messages, or resume an unverified new Worker.
export async function recover(api, previous, {deadline, now = () => Math.floor(Date.now()/1000)}) {
  require(Number.isSafeInteger(deadline) && deadline > 0 && now() >= deadline, 'LEASE_NOT_EXPIRED');
  await sameVersion(api, previous);
  const crons = await api.crons();
  requireKnownSubset(crons);
  const watcher = await api.watchdog();
  if (equalCrons(crons) && watcher === 'active') return 'ALREADY_NORMAL';
  await api.noDeployments();
  await api.noWatchdogRuns();
  await safeWork(api, {allowRunningCron: false});
  // Recheck immediately before any writes, to reject intervening changes.
  await sameVersion(api, previous);
  await api.noDeployments();
  require(equalCrons(await api.crons(), crons) && await api.watchdog() === watcher, 'STATE_CHANGED_DURING_CHECK');
  if (!equalCrons(crons)) {
    // On ambiguous transport failure, verify the changed state; never blindly retry.
    try { await api.restoreCrons(); } catch { /* readback below is authoritative */ }
    require(equalCrons(await api.crons()), 'CRON_RESTORE_UNVERIFIED');
  }
  await sameVersion(api, previous);
  await api.noDeployments();
  require(equalCrons(await api.crons()), 'CRON_RESTORE_UNVERIFIED');
  if (watcher === 'disabled_manually') {
    const current = await api.watchdog();
    if (current !== 'active') {
      require(current === 'disabled_manually', 'WATCHDOG_UNVERIFIED');
      try { await api.enableWatchdog(); } catch { /* readback below is authoritative */ }
    }
  }
  require(await api.watchdog() === 'active' && equalCrons(await api.crons()), 'WATCHDOG_RESTORE_UNVERIFIED');
  await sameVersion(api, previous);
  return 'RESTORED';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2];
    const env = process.env;
    const config = validateContext(env, mode);
    const api = createApi({env, config});
    if (mode === 'preflight') {
      await preflight(api, env.APPROVED_PREVIOUS_VERSION);
      const deadline = Math.floor(Date.now()/1000) + LEASE_SECONDS;
      require(env.GITHUB_OUTPUT, 'OUTPUT_UNAVAILABLE');
      appendFileSync(env.GITHUB_OUTPUT, 'deadline=' + deadline + '\nprevious_fingerprint=' + versionFingerprint(env.APPROVED_PREVIOUS_VERSION) + '\n');
      console.log('Baseline read-only verification passed.');
    } else {
      require(env.LEASE_INTENT === 'arm', 'LEASE_NOT_ARMED');
      const deadline = Number(env.LEASE_DEADLINE);
      const result = await recover(api, env.APPROVED_PREVIOUS_VERSION, {deadline});
      console.log('Recovery result: ' + result + '. Natural trigger execution still requires verification.');
    }
  } catch (error) {
    const code = /^[A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'UNVERIFIED_FAILURE';
    console.error('Recovery stopped: ' + code + '. No unverified code rollback or DB restoration. Check actual scheduler state.');
    process.exitCode = 1;
  }
}
