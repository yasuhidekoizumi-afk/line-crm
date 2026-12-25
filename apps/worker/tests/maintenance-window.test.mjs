import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyMaintenanceWindow } from '../scripts/verify-maintenance-window.mjs';

const prev = '11111111-1111-4111-8111-111111111111';
const next = '22222222-2222-4222-8222-222222222222';
const env = { MAINTENANCE_VERIFIED:'true', APPROVED_PREVIOUS_VERSION:prev,
  GITHUB_ACTIONS:'true', GITHUB_REF:'refs/heads/main', GITHUB_REPOSITORY:'example/synthetic',
  CLOUDFLARE_ACCOUNT_ID:'synthetic', CLOUDFLARE_API_TOKEN:'synthetic', GH_TOKEN:'synthetic' };
const config = {name:'synthetic-only',account_id:'synthetic'};
function mock({cron=[],watchdog='disabled_manually',active=false,version=prev,mixed=false,unreachable=false}={}) {
  return async (url,opts) => {
    assert.equal(opts.method,'GET');
    if (unreachable) return new Response(null,{status:403});
    if (url.endsWith('/schedules')) return Response.json({success:true,result:{schedules:cron}});
    if (url.endsWith('.yml')) return Response.json({state:watchdog});
    if (url.includes('/runs?')) return Response.json({total_count:active?1:0,workflow_runs:active?[{}]:[]});
    if (url.endsWith('/deployments')) return Response.json({success:true,result:{deployments:[{versions:mixed?[{version_id:prev,percentage:50},{version_id:next,percentage:50}]:[{version_id:version,percentage:100}]}]}});
    throw new Error('Unexpected URL');
  };
}
const verify = (options={},mode='before',override={}) => verifyMaintenanceWindow({mode,env:{...env,...override},config,request:mock(options)});
test('allows drained maintenance with exactly approved previous version',()=>verify());
test('after deployment cron stays paused and new version is single-active',()=>verify({version:next},'after'));
for(const [name,options,mode,override] of [
  ['cron active',{cron:[{cron:'* * * * *'}]}],
  ['watchdog enabled',{watchdog:'active'}],
  ['undrained watchdog',{active:true}],
  ['version drift',{version:next}],
  ['mixed version',{mixed:true}],
  ['unavailable API',{unreachable:true}],
  ['deployment unchanged',{},'after'],
  ['no approval',{},'before',{MAINTENANCE_VERIFIED:'false'}],
  ['short version ID',{},'before',{APPROVED_PREVIOUS_VERSION:'11111111'}],
]) test('rejects '+name,()=>assert.rejects(verify(options,mode,override)));
