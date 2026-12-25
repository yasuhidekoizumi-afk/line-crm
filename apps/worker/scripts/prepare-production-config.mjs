import { writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { pausedReleaseConfig, REHEARSAL_NAME, REHEARSAL_ACCOUNT, REHEARSAL_DB } from './paused-release-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_ACTIONS !== 'true') {
  throw new Error('Production configuration is allowed only in main GitHub Actions');
}
let c;
try {
  c = JSON.parse(process.env.CRM_PRODUCTION_CONFIG_JSON || '');
} catch {
  throw new Error('Missing or invalid private production configuration');
}
// Reject placeholders, missing bindings, or additional deployment environments.
const valid =
  typeof c.name === 'string' && c.name.length > 0 && c.name !== 'crm-local-validation' && c.name !== REHEARSAL_NAME &&
  c.account_id === process.env.CLOUDFLARE_ACCOUNT_ID &&
  typeof c.account_id === 'string' && c.account_id.length > 0 && c.account_id !== REHEARSAL_ACCOUNT &&
  c.main === 'src/index.ts' &&
  c.d1_databases?.length === 1 && c.d1_databases[0].binding === 'DB' &&
  typeof c.d1_databases[0].database_id === 'string' &&
  /^[0-9a-f-]{36}$/i.test(c.d1_databases[0].database_id) &&
  c.d1_databases[0].database_id !== '00000000-0000-4000-8000-000000000001' && c.d1_databases[0].database_id !== REHEARSAL_DB &&
  typeof c.d1_databases[0].database_name === 'string' &&
  c.r2_buckets?.length === 1 && c.r2_buckets[0].binding === 'IMAGES' &&
  typeof c.r2_buckets[0].bucket_name === 'string' && c.r2_buckets[0].bucket_name.length > 0 &&
  !c.env &&
  c.assets?.not_found_handling === 'single-page-application';
if (!valid) throw new Error('Private production configuration failed binding validation');
// Keep the independently established maintenance window in force after publication.
c = pausedReleaseConfig(c);
// Do not log, commit or upload this runner-local configuration.
writeFileSync(resolve(root, 'wrangler.json'), JSON.stringify(c), { mode: 0o600, flag: 'wx' });
unlinkSync(resolve(root, 'wrangler.toml'));
console.log('Private production configuration installed on ephemeral runner');
