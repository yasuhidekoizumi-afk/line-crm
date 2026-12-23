# Production release candidate (not deployed)

## Scope
- Dedicated profile Worker, not the LINE CRM Worker. Existing app proxy remains `/apps/oryzae-profile-stage` to avoid app reinstall.
- Keep encrypted Shopify credentials and existing shop domain. Keep invocation logs/traces disabled (including URL query strings); do not log requests, tokens, or customer data.
- Default mode is staging, with the pre-existing allowlist. Only explicit `PROFILE_MODE=production` enables all signed-in customers, and production writes require a customer-bound, time-limited edit token. No CORS and no email mutation. Shop, path, signature, timestamp, and customer identity are validated independently; unknown or duplicate query params rejected.
- Theme patch replaces only the basic info section and its obsolete email handler, leaving the rest of the current MAIN theme unchanged. Email changes use Shopify's verified first-party profile flow.
- Japan domestic default shipping addresses only; no changes to recipient names/phones, unrelated addresses, order or subscription data.

## Release gates
1. `node --test worker.test.mjs` (17 tests passed locally on 2026-12-23).
2. Record current dedicated Worker version and current MAIN theme file for rollback. Deploy candidate Worker with staging mode; verify live app proxy from authorised test session. Check logs/traces settings remain disabled; no credential exposure.
3. Apply `node apply-theme-profile.mjs original.liquid candidate.liquid` to a fresh MAIN source, review diff; test the resulting profile form in the unpublished staging theme with the new Worker (especially token and saved values). Confirm unauthenticated requests rejected. No real customer other than the consenting test account.
4. Activate `PROFILE_MODE=production` only on the dedicated profile Worker after confirming gates. Verify the same logged-in profile and denial for unauthenticated requests. The production switch is not a change to Shopify admin scopes.
5. Apply the narrowly scoped patch to the current MAIN theme through the theme tools and publish explicitly authorized changes only. Verify live mypage on authorized test account and inspect basic surrounding navigation, points and LINE link. Do not publish the entire older staging theme.
6. If issues occur, restore the original main theme section and revert dedicated Worker version / set staging mode, without modifying unrelated workers or customer records.

Status at creation: GitHub release candidate only. No production Worker or MAIN theme changes.
