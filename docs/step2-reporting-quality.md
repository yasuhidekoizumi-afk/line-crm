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
