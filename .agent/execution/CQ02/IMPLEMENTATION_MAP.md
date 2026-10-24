# CQ02 source map — 801c1b53473428ebef9e30d054ba52281c075d9b
- `packages/admin/src/application-api.ts` currently exports `applicationAssertionSigningInput`, `APPLICATION_SUBJECT_BINDING_DOMAIN`, `applicationSubjectBindingInput`, `applicationAssertionProof`. It owns `signApplicationAssertion` and the existing signer, which must remain.
- `packages/control-plane/src/application-gateway.ts` duplicates those 4 byte-level exports, but owns `createHmacApplicationAssertionVerifier`, `verifySubjectBound`, `constantTimeEquals`, nonce and freshness. These never move.
- `packages/contracts/src/common.ts` exports `stableStringify` sorting object keys / JSON-escaping newlines; `application-api.ts` already exports the principal subject type. New `application-assertion-codec.ts` must import from those direct modules with no runtime cycle, and export through `packages/contracts/src/index.ts`.
- #553 open refactor PR touches 27 v0.6 cross-package files only; none of the 4 CQ02 target source files. Controller must re-check live merge state and conflict before final integration, never inherit #553 tests.
- No HTTP route registration, CI, dependency, schema or package change in CQ02.
