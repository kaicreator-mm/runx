# CQ04 required independent Store/authorization review

- [ ] Exact PR HEAD and current version, #564 native CLOSED, PR #549 disposition
- [ ] Record_json is authoritative for all 3 index WHERE expressions; no redundant SQL columns
- [ ] Nonunique idempotent expression index only; no schema-head bump or destructive migration
- [ ] LIMIT 2 with no full-table decode; no tenant/state filter before ambiguity check
- [ ] deployment/job tenant guard occurs strictly before Store call
- [ ] zero/one/foreign/two+ and corrupt/malformed candidate fail closed; no new ticket path
- [ ] Real Linux Node24+SQLite query plan on R=100,1k,10k with index, rollback & older source reopen
- [ ] P0/P1/P2 and true commands/exits at exact SHA, CQ11 still NOT_RUN
