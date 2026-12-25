import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { pausedReleaseConfig, REHEARSAL_NAME, REHEARSAL_ACCOUNT, REHEARSAL_DB } from './paused-release-config.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const configFile = resolve(root,'wrangler.json');
const original = resolve(root,'wrangler.toml');
const saved = resolve(root,'wrangler.toml.rehearsal-original');
assert.ok(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'pull_request', 'PR CI only');
assert.ok(!existsSync(configFile) && !existsSync(saved), 'Refuse to overwrite any existing config');
const originalText = readFileSync(original,'utf8');
assert.ok(originalText.includes('crm-local-validation') && originalText.includes('crm-validation-synthetic'));
const fixture = pausedReleaseConfig({
  name: REHEARSAL_NAME, account_id: REHEARSAL_ACCOUNT, main:'src/index.ts',
  compatibility_date:'2024-12-01', workers_dev:false, preview_urls:false,
  triggers:{crons:['* * * * *','0 * * * *','0 0 * * *']},
  assets:{directory:'../web/out',not_found_handling:'single-page-application'},
  d1_databases:[{binding:'DB',database_name:'synthetic-only-never-deploy',database_id:REHEARSAL_DB}],
  r2_buckets:[{binding:'IMAGES',bucket_name:'synthetic-only-never-deploy'}],
});
assert.deepEqual(fixture.triggers.crons, []);
assert.equal(fixture.keep_vars,true);
renameSync(original,saved);
try {
  writeFileSync(configFile,JSON.stringify(fixture),{flag:'wx',mode:0o600});
  const env = {...process.env};
  for (const key of Object.keys(env)) {
    // Local build must not use any account/integration credentials.
    if (/^(CLOUDFLARE_|CF_|CRM_PRODUCTION_|SHOPIFY_|LINE_CHANNEL_|RESEND_)/.test(key)) delete env[key];
  }
  const command = (cmd,args) => {
    const result=spawnSync(cmd,args,{cwd:root,env,stdio:'inherit'});
    assert.equal(result.status,0,'Synthetic build/verification failed');
  };
  command('pnpm',['build']);
  command('node',['scripts/verify-worker-target.mjs','production-rehearsal']);
  console.log('Fake production-shape build confirms cron remains empty, variables retained, and no public route.');
} finally {
  if(existsSync(configFile)) unlinkSync(configFile);
  renameSync(saved,original);
}
