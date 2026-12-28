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
