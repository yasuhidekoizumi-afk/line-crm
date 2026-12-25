// Pure transformation shared by the release runner and the synthetic rehearsal.
export const REHEARSAL_NAME = 'crm-release-shape-rehearsal';
export const REHEARSAL_ACCOUNT = '00000000000000000000000000000000';
export const REHEARSAL_DB = '00000000-0000-4000-8000-000000000002';
export function pausedReleaseConfig(config) {
  return { ...config, triggers: { ...(config.triggers ?? {}), crons: [] }, keep_vars: true };
}
