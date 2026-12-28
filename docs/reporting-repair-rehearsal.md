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
