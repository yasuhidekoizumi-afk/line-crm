# STEP2-A: reporting data quality (read-only)

This change is a reporting projection, not a data repair job. No new D1 writes,
migrations, recipient selection changes, role changes, order updates, scheduled
jobs, or points operations are included.

## Metric contract

- JP Shopify store, JPY; eligible orders by processed timestamp, inclusive
  Japanese calendar dates using half-open instant bounds.
- Exclude cancelled, fully refunded, voided and known test orders. An older D1
  row without a valid raw payload is not proof that it is not a test order.
- Order total = sum of order total_price, already after discounts. The product
  subtotal is not the same as Shopify's accounting net sales. No second discount
  subtraction; discount ratio = discounts / (order total + discounts).
  Partial later refunds, tax, shipping, and sales report reversal timing
  require separate accounting definitions. Do not label this snapshot net sales.
- Unique customers are distinct nonempty Shopify IDs, not inferred persons.
- Current confirmed LINE linkage is a conservative lower bound, based on exact
  consistent IDs. Shopify placeholders, different stored references, foreign
  shop ID matches, multiple candidates, unknown IDs, and a LINE identity shared
  by multiple Shopify IDs are classified separately, not auto-merged.
- Current linkage is not attribution, historical linkage at purchase, or
  evidence of causal conversion effects. Product amounts are quantity × stored
  unit price before discounts. Legacy cohorts and channel/F2 estimates remain
  reference-only until separately validated.
- Shopify response paging requires completion, safe same-origin cursor,
  unique IDs, eligible JPY amounts and explicit date bounds. D1 is provisional
  if live is unavailable. Compare count and amount; aggregate equality does
  not prove per-order reconciliation.

## Proposed acceptance gates (before production release)

1. Draft PR checks, Worker/Web isolated build, and regression suite succeed.
2. Reconcile per-order IDs and statuses in a restricted, read-only session for
   a closed week; investigate unmatched orders (including deletion, editing,
   refunds and ingestion timing). Only publish aggregate results.
3. Compare old and new metrics on closed and current periods, including
   midnight boundaries, and inspect identity categories and reverse conflicts.
   Do not repair or merge records based solely on a reporting classification.
4. Benchmark D1 row reads/latency on realistic sanitized data, especially
   historical CTEs. Do not deploy if resource or latency budget is exceeded.
5. Check Shopify consent sync errors and freshness independently; old
   subscribed_email values are not consent. Maintain all existing fail-closed
   send checks until verified. No syncing/sending for this reporting PR.
6. Establish separate approval for any data changes and production maintenance
   window, verify release-safety prerequisites, then staged release/rollback
   and live read-only acceptance. Never run backfill or re-compute as a test.

Follow-up: order-level reconciliation, consent root cause, cohort eligibility
and maturity, historical purchase-time identity, explicit campaign source and
accounting sales definitions. Keep ambiguous cases for restricted manual review.


## STEP2-B (draft): separate business reports and individual reconciliation

- ShopifyQL official order count, total sales, net sales and average order value
  are separate from the current eligible-order snapshot, not recomputed from
  stored order totals. A cancellation/refund on a later date can legitimately
  make the two periods/definitions different. ShopifyQL unavailable is **not**
  zero; never substitute the ledger. Confirm the app token can read the report.
- An authenticated read-only weekly comparison and owner/admin audit
  (`GET /api/shopify/orders/reconciliation?from=...&to=...`, max 31 days and
  5,000 records) compare exact individual IDs internally, including eligible/
  excluded statuses, money, discount, JST date and customer identity. Only
  aggregate counters are returned. Equal sums/counts alone cannot pass the
  individual audit. The bounded scan cannot claim completeness on truncation.
- The signed cancellation webhook previously only reversed points; the draft
  now projects verified JP cancellation state into an *existing* order row
  without touching amounts, points, customers, sends or inserting missing
  orders. A delayed paid-event upsert does not erase cancellation state.
  New orders persist only a minimal test flag, never a new full raw payload.
  Missing rows, standalone refunds, out-of-order delivery before insertion,
  and historical discrepancies still require reconciliation; do not replay
  point webhooks or overwrite historical rows to fix a report.
- The standalone cohort uses the first eligible order observed in the D1
  history, exact Shopify IDs, and the conservative current LINE identity
  projection. 30/90-day conversion denominators require the entire
  observation window to have passed before the JST cutoff. Unknown and
  contradictory current linkage are not confirmed non-LINE. The observed
  purchase amount per person is not net revenue, profit, or future LTV.
  No customer_journey rebuild or merge is performed. Legacy metrics retain
  warning labels until their separate definitions are verified.
- Shopify consent field availability is distinct from permission of this
  specific production Worker token. Cron currently uses the static token;
  manual sync uses the resolved token helper. The owner/admin read-only
  `GET /api/email/consent-diagnostic` compares the two credential paths
  using a one-record field probe and returns status codes only. It does not
  change the credential, run sync, or authorize sending. Preserve all
  delivery gates; independently verify the production logs and current
  sync state before deciding whether to change token selection.

Additional acceptance: verify actual order-by-order differences on a closed
period, official ShopifyQL scope, event headers and cancellation status,
standalone refunds/gaps and out-of-order webhook behavior on isolated data,
and the query-cost budget with representative synthetic history. Confirm
all integration and UI builds at the draft head; no deployment, historical
repair, consent sync, notification or point replay until separate approval.

- For currently eligible orders the Shopify total_price (before refund
  deductions) and current_total_price (current value after adjustments) are
  separate. If any current total is absent or invalid, the latter is unknown;
  D1 does not invent a current amount. Neither is net sales or cash receipts.
