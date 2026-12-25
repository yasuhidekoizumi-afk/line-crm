import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

function demand(condition, message) {
  if (!condition) throw new Error(message);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Never issue a mutation. A missing, malformed or unreachable response fails closed.
export async function verifyMaintenanceWindow({mode, env, config, request = fetch}) {
  demand(['before', 'after'].includes(mode), 'Invalid maintenance verification mode');
  demand(env.MAINTENANCE_VERIFIED === 'true', 'Operator maintenance verification is required');
  demand(uuid.test(env.APPROVED_PREVIOUS_VERSION ?? ''), 'Full previous Worker version UUID required');
  demand(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF === 'refs/heads/main', 'Main CI only');
  demand(config.account_id === env.CLOUDFLARE_ACCOUNT_ID && config.name && env.CLOUDFLARE_API_TOKEN, 'Missing approved Cloudflare target');
  demand(env.GH_TOKEN && /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? ''), 'Missing GitHub target');
  async function json(url, token) {
    const res = await request(url, {method:'GET', headers:{Authorization:'Bearer '+ token,Accept:'application/json'}, redirect:'error', signal:AbortSignal.timeout(10000)});
    demand(res.ok, 'Maintenance inspection API failed');
    return res.json();
  }
  const cf = 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(config.account_id) + '/workers/scripts/' + encodeURIComponent(config.name);
  const gh = 'https://api.github.com/repos/' + env.GITHUB_REPOSITORY + '/actions/workflows/scheduled-broadcast-watchdog.yml';
  const schedules = await json(cf + '/schedules', env.CLOUDFLARE_API_TOKEN);
  demand(schedules.success === true && Array.isArray(schedules.result?.schedules) && schedules.result.schedules.length === 0, 'Cloudflare cron is not confirmed stopped');
  const watchdog = await json(gh, env.GH_TOKEN);
  demand(watchdog.state === 'disabled_manually', 'Watchdog must be deliberately disabled');
  for (const status of ['queued','in_progress','requested','waiting','pending']) {
    const runs = await json(gh + '/runs?per_page=1&status=' + status, env.GH_TOKEN);
    demand(runs.total_count === 0 && Array.isArray(runs.workflow_runs) && runs.workflow_runs.length === 0, 'Watchdog has undrained or unverified work');
  }
  const deployment = await json(cf + '/deployments', env.CLOUDFLARE_API_TOKEN);
  const versions = deployment.result?.deployments?.[0]?.versions;
  demand(deployment.success === true && Array.isArray(versions) && versions.length === 1 &&
    versions[0].percentage === 100 && uuid.test(versions[0].version_id), 'Single-version deployment not verified');
  demand(mode === 'before' ? versions[0].version_id === env.APPROVED_PREVIOUS_VERSION :
    versions[0].version_id !== env.APPROVED_PREVIOUS_VERSION, 'Active Worker version did not match transition');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(readFileSync(new URL('../wrangler.json', import.meta.url), 'utf8'));
    await verifyMaintenanceWindow({mode:process.argv[2], env:process.env, config});
    console.log('Maintenance inspection passed; cron/watchdog remain disabled. In-flight and webhook review is operator responsibility.');
  } catch (error) {
    // No URLs, headers, bindings, credentials or upstream response bodies in public logs.
    console.error('Maintenance inspection failed; do not deploy or resume schedulers.');
    process.exitCode = 1;
  }
}
