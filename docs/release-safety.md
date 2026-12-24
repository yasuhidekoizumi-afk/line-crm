# CRM release safety

## Validation

The default Worker config has only a synthetic database UUID. Local tests and PR builds must not use real customer records, live integration keys, production storage, schedules, custom domains, or external sends. PR Checks validates the generated Worker configuration and runs a real local D1 smoke test with synthetic fixtures.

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

Do not automatically retry any delivery whose result is uncertain. A Worker rollback does not undo D1 writes or external delivery. Before restoring a prior Worker version, stop new automated deliveries and reconcile in-flight/held records; old code may not know about newer duplicate-prevention markers. Prefer targeted repair over a D1 Time Travel restore, because restoring the entire database overwrites newer orders, point changes and delivery history. A database restore needs a separate explicit decision.

## Email safety during release

Do not enable marketing email until the JP Shopify consent ledger is fully synchronized (per-recipient snapshot within 24 hours) and the unsubscribe/suppression behavior and delivery queue are verified. A partial, missing, stale or failed synchronization must deny marketing delivery. This does not grant additional staff permissions or change reservations. Customer service replies are distinct from marketing mail; use only authorized operators and channels.
