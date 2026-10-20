# CQ03B required independent exact-HEAD review

- [ ] PR SHA and version base are exact and native predecessor #563 closed
- [ ] Scope: packages/control-plane/src/store/{sqlite,row-codecs,records,errors}.ts plus directly related Store tests; .agent/execution/CQ03B/**
- [ ] No changed runtime permission/SQL/schema/transaction/tenant/CSRF/escaping semantics
- [ ] No second DB owner, error constructor, circular runtime imports, fake-empty failure result
- [ ] pnpm -r typecheck; packages/control-plane store, environment-store, runtime-revisions, single-active, store-breakglass, store-enforcement; direct malformed/null/NaN/JSON/error identity tests; Linux nonroot cross-domain SQLite; review required.
- [ ] P0/P1/P2 and actual test tuple/exits written to Issue and PR; no untested PASS
- [ ] Controller independently checks current version HEAD before merge; CQ11 remains NOT_RUN
