# API001 review checklist — pack

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

## A. Draft/binding integrity

- [x] Dependency complete: CHK001@855850e13cabdb495f1c6a4413bc6c6698ceb2d0 merged before builder dispatch.
- [ ] `prep/v0.4-API001` is never treated as implementation branch.
- [x] Controller replaced every `<BIND_AT_CHK001_MERGE>` placeholder at binding and `manifest_sha` in the bound-state reconciliation.
- [ ] Final `base_sha`, `base_tree`, CHK001 completion identity and task branch match current JIT base.
- [ ] RT001/ENV001 identities remain exact/current.
- [ ] Six required core artifact names occur exactly once; optional `LOCAL_AGENT_PROMPT.md` is present.
- [ ] Positive material paths are re-read; unknown material drift fails closed.

## B. Scope / write set

- [ ] Production changes stay within API001-owned contracts modules/tests plus one slot-4 export.
- [ ] L3 and later `verify/v0.4-api001/**` are the only non-code owned paths.
- [ ] No package.json/lockfile/workspace/toolchain change.
- [ ] No `packages/admin`, CP Store/service, CLI, UI, route/router or middleware edit.
- [ ] No token signing/checking, cookie/session, CSRF, Bearer parsing, HTTP transport or new IAM implementation.
- [ ] No RT001/ENV001/CHK001 schema duplication/redefinition.

## C. Frozen application contract

- [ ] DTO inventory covers all W0-R1 application families.
- [ ] POST/accepted is distinct from authoritative lifecycle completion.
- [ ] Workspace root/exclusions, runtime/revision/owner identity, allocation fact, checkpoint/currentness, operation ID/phase/terminal outcome and purge-pending truth are representable.
- [ ] Resume distinguishes absent vs missing/corrupt/wrong checkpoint and never fabricates READY.
- [ ] Save/Release ambiguous/failure outcomes preserve upstream truth.

## D. Principal / authorization

- [ ] Principal represents authenticated user or machine/token subject, frozen role and verified tenant.
- [ ] Role vocabulary is compatible with `viewer|operator|admin`.
- [ ] Viewer reads only visible own-tenant objects and cannot mutate.
- [ ] Operator is tenant-bounded for reads/mutations.
- [ ] Admin cross-tenant targeting is deliberate/auditable, not implicit.
- [ ] Machine credentials inherit same role+tenant rules.
- [ ] Non-admin tenant cannot be widened by body/query/header.
- [ ] Guessed IDs and private logs/history/build/runtime/checkpoint/evidence are per-object authorized.
- [ ] Not-visible/forbidden outcomes do not disclose foreign-object existence.

## E. Assertion / safe errors

- [ ] Assertion binds method/path/body hash, tenant/role, issuance/expiry, nonce and op key.
- [ ] Verifier is required before domain entry; missing/unconfigured verifier fails closed.
- [ ] X-Tenant/X-Role/global service-token facts alone cannot establish Principal authority.
- [ ] Agent auth and owner/op fences remain separate upstream ports.
- [ ] Safe outcomes include invalid/unauthenticated/forbidden-not-visible/conflict/unsupported/unavailable/ambiguous/operation failure.
- [ ] Public errors/outcomes contain no credentials, session/Bearer material, signed URLs or foreign private evidence.
- [ ] Same-key/different-input conflicts; retry/poll cannot authorize recapture or replay.

## F. Tests / evidence

- [ ] Every `TEST_MATRIX.yaml` P/N/F case has one-to-one pure test mapping.
- [ ] Full viewer mutation and operator/machine cross-tenant/guessed-ID cases exist.
- [ ] Forged tenant/role/method/path/body/expiry/nonce, missing verifier and unsafe-error cases exist.
- [ ] Save overlap/failure, ambiguous Release, invalid Resume and tombstone failure oracles exist.
- [ ] Pure tests make no deployed transport/auth/CSRF/CP/UI security claim.
- [ ] Local Validator runs all five required commands on exact code commit C and binds raw evidence/checksums.
- [ ] Fresh independent Reviewer audits final evidence-bound exact SHA/full write set.

## G. Shared export / completion

- [ ] Contracts index has exactly one API001 export immediately after merged CHK001.
- [ ] No unrelated index change.
- [ ] Review PASS is not API002/INT001/VAL001/Release PASS.
- [ ] Merge occurs only after separate Controller authorization.
