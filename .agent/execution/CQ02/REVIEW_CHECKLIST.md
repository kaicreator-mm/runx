# CQ02 independent exact-HEAD review checklist
- [ ] Confirm #560 closed/integrated and native #562 blocked_by points to #560, source head/base/Task Pack/currentness still matches
- [ ] Freeze original signer/verifier literal canonical UTF8 and HMAC hex independently; compare exact old/new output incl Unicode, escaping and null/undefined subject
- [ ] Prove single shared codec and re-exports from both legacy modules, CP verifier semantics untouched
- [ ] Verify role/tenant/body/path/nonce/subject tampering all fail closed, never replay nonce
- [ ] Verify exact changed paths within approved allowlist; no product authority/schemas/CI/lock modifications
- [ ] Review source/negative tests by independent actor at exact PR SHA
- [ ] Local nonroot Node24 focused contracts/Admin/CP tests + typecheck and command exits required, else NOT_RUN/BLOCKED
- [ ] Controller reconfirms current version integration head, #553 delta, affected material paths and merges only to version branch
- [ ] CQ11 final release validation remains separate
