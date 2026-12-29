# Offline reporting repair rehearsal

The planner is a development-only module with no credentials, network access,
production database adapter, scheduler, or deployment command. Its test
fixtures are entirely synthetic. The expected store and explicit target
manifest must be independently verified by a future caller. No real identifiers,
credentials, operational metrics, or order snapshots belong in source control.

The planner validates complete source pages, exact identifiers, supported
currency and monetary values, and source versions; ambiguous or disputed rows
are held rather than deleted or overwritten. Inserts include order and item
rows together, and a narrow forward status update uses conditional predicates.
The planner does not copy an existing full payload onto a plan. An existing
payload and customer linkage are preserved. Statements are parameterized and
limited to the reporting order/item tables. The in-memory SQLite rehearsal
checks transactional rollback, idempotence, conflicts and unrelated-state
preservation. It is not a production D1 transaction proof.

A future, separately reviewed release must test a bounded transaction adapter,
refresh source and ledger data, verify item ownership and backup/rollback,
and re-audit exact records. No automatic writes, external notifications,
customer merges, consent changes or point operations are part of this module.
The read-only audit classifier labels incomplete evidence as incomplete, not
healthy. No monitor runs automatically.

Run the isolated suite with Node 22+:

```sh
node --test apps/worker/tests/reporting-step2d.test.mjs
```


## Local D1 batch transaction rehearsal

The batch compiler generates bounded, parameterized statements for the
explicit plan. An order and its items are never split across transactions.
The compiler rejects oversized orders rather than silently truncating or
partially writing them. A precondition or postcondition mismatch intentionally
raises a query error inside the batch, so the D1 transaction rolls back,
including earlier changes in that batch. Strict insert constraints and
compare-and-swap predicates prevent overwrite and stale status updates.
Each independently committed batch still requires a read-only verification;
a later batch failure does not roll back an earlier committed batch.
An unknown receipt is not a retry signal. Re-audit before any resume decision.

CI exercises both a fast SQLite fixture and Wrangler's installed local D1
simulator with generated dummy records. The local D1 fixture is in memory,
has no production bindings or credentials, and does not deploy a Worker.
This verifies local binding transactions, not a live database repair.
A production operation still requires a separate reviewed adapter, a
fresh source-and-ledger manifest, a verified recovery point, approval,
and a controlled maintenance window. Whole-database recovery would also
revert unrelated writes, so it must not be used as an automatic response
to a reporting-only discrepancy.

Run the local D1 binding suite after installing repository dependencies:

```sh
cd apps/worker
REPORTING_D1_TEST=1 node --test tests/reporting-step2f-d1.test.mjs
```

## Single-use operator adapter and private recovery evidence

The operator adapter is deliberately not an HTTP endpoint, a Worker entry
point, a scheduled job, a deploy command, or a general-purpose query console.
It accepts an independently authenticated D1 binding and trusted callbacks,
not a caller-supplied SQL string or compiled plan. No live config, database
identifier, source rows, credentials or operating counts are in this repo.

- A read-only preview checks an exact bounded manifest against a fresh
  complete source snapshot and primary-start D1 sessions. It requires exact
  order IDs, source shop and complete item pages, and rejects test orders,
  unexpected holds, duplicate/changed targets, incompatible item rows,
  unexpected triggers and absence of session support. Only explicitly listed
  manual holds remain untouched. A status-only patch is rejected if its transactional item snapshot differs;
  current catalog product type and variant title may differ from historical
  metadata, are counted separately, and are never overwritten. A different
  product/variant identifier is never accepted as catalog-only drift. No
  implicit product or customer repair is attempted.
- Approval is tied to the SHA-256 content digest of source normalization,
  target scope, current D1 snapshot and generated bounded statements. The
  trusted operator must verify the actual binding and code release, fresh
  backup/recovery evidence, pending work and authorized maintenance window.
  A fresh source fetch and D1 re-read are mandatory before submission;
  the approval expires. This is content binding, not authentication.
- The stronger exact executor adds in-transaction predicates for inserted
  order/item fields, full original and final status rows and retained items.
  It checks that no unexpected order/item trigger is installed and the two
  table definitions still match the approved snapshot inside each batch. The statement
  and order budgets remain bounded, with status and insert batches separated.
  Exact checking adds statements relative to the earlier compiler's estimate.
- Each batch is preceded by a durable intent record and checked with a
  sequentially consistent D1 session after commit. Any unexpected result,
  changed data, uncertain response, expired maintenance or journal failure
  stops later batches. The single-use object cannot execute twice. It never
  automatically retries, undoes committed batches, invokes webhooks, sends
  messages, or modifies customer links, points or consent.
- Final read-only audit compares *all* targets, including explicit holds,
  to the expected state and verifies target-scoped order, line, quantity,
  original-order JPY, cancellation, test metadata and financial status
  aggregates. Original amounts are not net revenue or ShopifyQL sales.
- A restart-safe, private evidence envelope retains only target IDs,
  projection column names, row digests and run scope. Its checksum detects
  accidental alteration, not adversarial substitution. It permits a later
  read-only comparison with before/expected-after states, including after a
  lost response. A matching after-state is not proof of who committed it.
  No recovery write or automatic resume is supplied.
- The Node operator store requires a new run directory under a pre-existing
  private 0700 directory owned by the operator, creates 0600 files exclusively,
  fsyncs evidence and each receipt, and refuses existing run IDs or symlink
  aliases. Use a private encrypted local disk; do not upload evidence or
  receipts to CI, public source control or messaging. No customer payload
  or credentials are written by the store. The operator must establish
  retention/access policy; the module does not delete evidence automatically.

The real D1 binding must be established separately by an authorized operator.
The current code does not provision a token, connect to production, start
maintenance, or publish an endpoint. Do not treat an arbitrary binding label,
a boolean callback or an approval digest as authentication. Use the supported
Cloudflare D1 binding batch operation, not assumptions about semicolon-delimited
REST statements. Local simulation is not a proof of live service transport.
If no authorized private binding, source fetch, durable store, monitoring or
fresh recovery point is available, stop before applying.

For real-world maintenance, acquire the fresh recovery point just before the
approved execution. Check in-flight webhooks, schedules and business
operations; do not silently pause them. Refresh the source and read scope,
generate the preview, review all held rows and only then explicitly authorize
the new digest. Verify exact records and operational KPIs, independently
review rollout/recovery, and confirm the production system's normal ingestion
cannot reintroduce gaps before declaring the incident resolved.

Run local checks (synthetic, no network):

```sh
node --test apps/worker/tests/reporting-step2g-executor.test.mjs apps/worker/tests/reporting-step2g-store.test.mjs
REPORTING_D1_TEST=1 node --test apps/worker/tests/reporting-step2g-executor.test.mjs
```

The optional source reader supplies a fixed, read-only Shopify Admin GraphQL
query over the trusted authenticated query callback. It verifies the returned
shop, retrieves only explicit non-held IDs, uses bounded node requests and
cursor-paginates all line items, rejects partial GraphQL responses, repeated
cursors/IDs, version changes during pagination and excessive capture time.
It does not ask for contact details, load credentials, or retry a failure.
Use a supported Shopify API version and validate the actual connection before
authorizing any write. Previous snapshots may not be relabelled as fresh.
