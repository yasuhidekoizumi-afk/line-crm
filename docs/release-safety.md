# CRM release safety

## Validation

The default Worker config has only a synthetic database UUID. Local tests and PR builds must not use real customer records, live integration keys, production storage, schedules, custom domains, or external sends. PR Checks validates the generated Worker configuration and runs a real local D1 smoke test with synthetic fixtures. The reminder rollback regression exercises an enrollment in the previous Worker query, D1-style atomic claim/quarantine, ambiguous external delivery, confirmed delivery, concurrent claims, explicit cancellation and completion.

Do not deploy the validation Worker to a remote account. The default identifier is a placeholder, not a real D1 instance. A remote test environment, if subsequently provisioned, must have separately authorized credentials, an isolated database and no production webhook or cron.

## Required private release settings

The main-only manual Worker release uses a private GitHub Actions secret named `CRM_PRODUCTION_CONFIG_JSON` containing the audited production Worker configuration in JSON. It should hold configuration only; integration credentials remain Cloudflare secrets. The existing Cloudflare authentication settings are required. Do not store the private configuration, real binding identifiers, or secrets in new source files or workflow logs.

The admin release additionally requires private `CRM_ADMIN_API_URL` and `CRM_ADMIN_DOMAIN` settings. Before configuring these items, confirm the actual production Worker and D1 binding in the Cloudflare dashboard. Do not configure guessed values.

## Release order

1. Confirm the active Cloudflare Worker and source revision, including any manually applied settings. Check the planned deployment target, preserve current credentials, and secure the current Worker version and a fresh D1 Time Travel bookmark privately.
2. Check pending broadcasts, scenario/reminder work, email consent and staff roles. Prefer a window outside scheduled campaigns. Review the production implications of any additive migration before running it.
3. Check all PR tests, then verify the reviewed main SHA. A merge alone must not deploy the Worker or Admin UI.
4. Explicitly dispatch the Worker workflow with that exact main SHA. Inspect system health and the deployed version, then dispatch the Admin UI at the same SHA. Verify real functionality without sending unsolicited customer messages.
5. Verify cron health, delivery errors, held deliveries, point changes and consent synchronization after deployment.

## Recovery

Do not automatically retry any delivery whose result is uncertain. A Worker rollback does not undo D1 writes or external delivery. The prior reminder query only selects active enrollments; a new reminder claim atomically quarantines the enrollment with its existing CHECK-compatible `cancelled` value and records a distinct hold. New UI/API presents this as `held` (確認待ち), never creates a false delivered row, and releases the quarantine only in the confirmed-delivery transaction. An in-flight cancellation remains cancelled. Old UI will show a quarantined enrollment as cancelled; its hold and claim rows remain the source of truth and must not be manually reactivated on that UI.

**No mixed-version traffic.** Before any version transition, stop the schedulers independently (Cloudflare cron and the GitHub Scheduled Broadcast Watchdog), verify that running jobs have finished, and reconcile in-flight/held records. Do not use the previous Worker emergency stop: it clears reservation times. A previous Worker already executing a send cannot be stopped by a database change made later. Never hand off between active schedulers without draining them; never use the old emergency stop or old resume control as a recovery shortcut.

Before a rollback, read the unresolved reminder claims, scenario/mail held records, in-flight broadcast/campaign status, and `loyalty_cancellation_reviews`. An unprotected reminder claim (no hold and no confirmed delivery), outstanding point cancellation review (the old code does not read this table), or uncertain in-flight external delivery blocks automatic rollback. Use a targeted forward fix or separately reviewed recovery checkpoint instead. Do not restore an old D1 image merely to make older code run: restoring overwrites new orders, point changes and delivery history. A database restore needs a separate explicit decision. Prefer targeted repair.

For a remote rollback rehearsal, provision an empty dedicated D1 and Worker, no integration keys, no schedules, no custom production route. Initialize a marker `crm_rollback_lab_identity` with value `synthetic-only-v1` only in that empty database. Use `build-reminder-rollback-lab.mjs` against the reviewed old and new reminder source to generate isolated Worker probes. These probes only use synthetic records and the exact reminder DB helper source; they are not full CRM deployments. Deploy old probe, initialize and inspect synthetic due steps, deploy new probe, exercise simulated acceptance/uncertainty, roll back Cloudflare to the old probe, and verify the held and delivered steps cannot be selected by the old selector. Remove or disable the public test route after the rehearsal. Never connect this harness to customer data or credentials.

## Email safety during release

Do not enable marketing email until the JP Shopify consent ledger is fully synchronized (per-recipient snapshot within 24 hours) and the unsubscribe/suppression behavior and delivery queue are verified. A partial, missing, stale or failed synchronization must deny marketing delivery. This does not grant additional staff permissions or change reservations. Customer service replies are distinct from marketing mail; use only authorized operators and channels.
