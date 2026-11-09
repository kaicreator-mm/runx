# v0.6.3 E3 Product-Parity Sidecar — #828

This is a **non-invasive supplement**, not a replacement for the original frozen Task DAG, [V01 #659](https://github.com/kaicreator-mm/runx/issues/659), [V02 #664](https://github.com/kaicreator-mm/runx/issues/664), or [V03 #665](https://github.com/kaicreator-mm/runx/issues/665). Product sources: [#631](https://github.com/kaicreator-mm/runx/issues/631), [#633](https://github.com/kaicreator-mm/runx/issues/633), [#637](https://github.com/kaicreator-mm/runx/issues/637). Audit: [#827](https://github.com/kaicreator-mm/runx/issues/827).

**Purpose:** The Owner-approved small private Cell can cheaply demonstrate internal Git mirror, Cell-local Verdaccio, Woodpecker, NFS and boot orchestration. That is good evidence, but cannot *replace* real external private upstream Clone via Cell HTTPS CONNECT, nor prove that a real ZCode+DeepSeek API call can leave the Cell. This verifier prevents a syntactically complete internal-only witness from being described as whole-product E3 PASS.

## Invocation (only after real source receipts exist)

~~~sh
node --check verify/v0.6.3/product-parity/check-product-parity.mjs
node --check verify/v0.6.3/product-parity/check-product-parity.test.mjs
node --test verify/v0.6.3/product-parity/check-product-parity.test.mjs
node verify/v0.6.3/product-parity/check-product-parity.mjs v01 PLAN.json V01-RECEIPT.json
node verify/v0.6.3/product-parity/check-product-parity.mjs v03 PLAN.json V03-RECEIPT.json
~~~

Node >=24 is required for the repository's pre-CI qualification. The helper itself uses only Node built-ins; it does **not** perform network, provider, Git, registry, SSH, NFS or DeepSeek calls.

## Contract

The plan must bind the **exact final version SHA**, true external Git HTTPS URL, registry endpoint with declared location (\`cell\` or \`external\`), true external DeepSeek HTTPS endpoint, RFC1918 private Cell HTTP proxy, private-only workers and a source-bound GitHub approval reference.

The V01 receipt contains real external private Git SHA clone observed *through the Cell proxy*, actual registry read (Cell-local is allowed if declared), successful HTTPS CONNECT to the external Git upstream, and deliberately injected proxy failure that prevented false READY/paid acquisition. Each event has an immutable \`{ref, sha256}\` proof pointer. The V03 receipt adds one actual external DeepSeek response routed via the Cell proxy. These pointers must be dereferenced and independently verified by the physical E3 reviewer. Do not put tokens, passwords, raw prompt content, API keys or private SSH keys in either JSON file.

Both receipts have \`schema: "runx/v0.6.3/e3-product-parity-evidence/v1"\`; the plan has \`schema: "runx/v0.6.3/e3-product-parity-plan/v1"\`. Synthetic fixtures are used only in unit tests, **never for real E3**.

The output is always **\`STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED\`**, *not* PASS. This additional check does not prove the witness strings are authentic or their target was reachable, does not assess cost/cleanup, and does not substitute for [V01's two-cycle checker](../woodpecker/README.md), [V02's protocol checker](../mcp/README.md), or V03's two-real-workers NFS/cross-crash qualification.

## Gate ownership and low-cost execution order

1. Keep the same-AZ private Cell and one-Worker-at-a-time, bounded campaign. Before provisioning, identify the **actual CP/Cell outbound route** to the chosen external Git upstream and DeepSeek endpoint. If no route exists without unsafe spend, stop and report BLOCKED; do not fake the model or clone.
2. Run internal-only two-cycle evidence (V01), then the external-source/proxy qualification as a separate explicitly labeled observation. The real external registry is **not mandatory** if Cell-local registry read is an explicit valid product choice.
3. V02 genuine MCP/SSH/sweeper remains independent. After it closes, V03's real AgentTask/DeepSeek/session A→destroy→B/crash E3 uses its own receipts. Pure tool registration (PR #824) is not a real model call.
4. Keep cost within the existing combined **USD 3.00 campaign cap**, record actual billing/census, reuse already qualified A01 and CI where unchanged. No production deployment, public inbound SSH/NFS, main merge or release.

**Issue #828 scope:** only the 3 new sidecar files; it is **not a 22nd root DAG node**. No mutation to existing V01/V02 source, frozen Packs or historical evidence.
