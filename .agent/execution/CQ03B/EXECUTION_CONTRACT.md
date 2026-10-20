# CQ03B exact-source execution contract

Authority: [frozen Task Pack](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md), [Issue #564](https://github.com/kaicreator-mm/runx/issues/564), ADS revision `584512e8566408bed479192753c12a036309d277`.
Source JIT `eaab8464d2179305c556797793f10c44656637d2`; predecessor #563 CLOSED in native GitHub dependencies; integration target `version/v0.6.1`. This work is not release qualification.

## Concern and scope
Move pure row-to-record and primitive decode functions from sqlite.ts to store/row-codecs.ts without altering decoding semantics, SQL, transaction/CAS, migration or error constructor identity.

Allowed: packages/control-plane/src/store/{sqlite,row-codecs,records,errors}.ts plus directly related Store tests; .agent/execution/CQ03B/**

Start with basic str/num/bool/json and Job/Lease/Agent/Allocation/Log/Artifact/Evidence/Assignment/NodeImage/BreakGlass/Enforcement row mappers. Retain b SQL bind, DatabaseSync/SQL/CAS/migrations in sqlite; no codec imports from sqlite.

Forbidden: new auth/tenant authority, schema/SQL/transaction/CAS changes, lockfiles, CI, unrelated code, unreviewed architecture, non-idempotent effects. Failure => stop, preserve typed fail-closed semantics. One writer branch; use exact SHA, no force push. PR only to version and merge after independent exact-head review/tests. Do not merge main.
