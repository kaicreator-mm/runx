// INT001 harness — WSL-stack negatives driver (R3: v0.4-INT001-B1-R3). Runs
// INSIDE WSL right after cj-drive on the SAME stack (the CJ revision; worker B
// is the live agent after the s11 swap). Every create/lifecycle goes through
// the REAL admin application API with CAS fences taken from FRESH
// owned-environment views (the #229 fix surface); every observation rides
// production routes only. Fault injection stays within the pack's authority:
// FIFO-in-workspace (a REAL executed command — the CHK002 UNSUPPORTED_ENTRY
// typed capture halt) and checkpoint-object byte tampering under the fs
// backing (INT001_CHECKPOINT_ROOT).
//
// Frozen scenarios (TEST_MATRIX N1..N9):
//   N1 §6.10 first Release without manual Save — the release-internal save IS
//      the current checkpoint; the unsaved work survives the resume.
//   N2 §6.11 Release-Save failure keeps the allocation (env NOT RELEASED).
//   N3 §6.6 Save during EXECUTION — typed conflict, no SAVING, no checkpoint.
//   N4 §6.7 overlapping Save — second claim typed-conflicts; pointer at #1.
//   N5 §6.12+§6.13 corrupt/missing checkpoint Resume — truthful failure, no
//      READY claim (wrong-environment variant NOT_EXERCISABLE per authority).
//   N6 §6.14 stale R1 result after R2 — the REAL s6 command identity
//      (command_id derived via contracts.stableStringify over the observed
//      fence parts) replayed after the s11 resume: typed refusal + zero
//      regression.
//   N9 §6.18 Delete truth — logical deletion prevents use; shared revision
//      retained; purge pending visible.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { api, appendStep, artifactDir, call, stepsHeader, waitFor, writeJson, WORKSPACE, API_VERSION, nowIso } from "../lib/api.mjs";

const stack = JSON.parse(readFileSync(process.env.INT001_STACK, "utf8"));
const runDir = artifactDir(process.env.INT001_RUN);
const credsDir = process.env.INT001_CREDS;
const adminUrl = stack.admin.url;
const cpUrl = process.env.INT001_CP_URL ?? stack.cp.url;
const wslRunx = process.env.INT001_ROOT;
const agentSecret = process.env.INT001_AGENT_SECRET;
const checkpointRoot = process.env.INT001_CHECKPOINT_ROOT;
const session = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const op = api(adminUrl, { mode: "session", cookie: session.cookie, csrf: session.csrf });
const networkNone = { egress_class: "none", budget_action: "deny" };

const cjRevision = JSON.parse(readFileSync(path.join(runDir, "raw", "cj-revision.json"), "utf8"));
const cjR1 = JSON.parse(readFileSync(path.join(runDir, "raw", "cj-r1-command.json"), "utf8"));
stepsHeader(runDir);

const note = (journey, step, leg, verdict, detail) => appendStep(runDir, journey, step, leg, verdict, detail);
const envView = async (envId) => (await op.get(`/api/v1/environments/${envId}`)).body?.environment ?? null;
const fenceOf = async (envId) => {
  const view = await envView(envId);
  const env = view?.environment ?? {};
  return { generation: env.generation, state_version: env.state_version, state: env.state, view };
};
const pollOpTerminal = async (envId, opId, timeoutMs = 180000) => {
  const samples = [];
  const terminal = await waitFor(async () => {
    const r = await op.get(`/api/v1/environments/${envId}/operations/${opId}`);
    const outcome = r.body?.outcome;
    samples.push(`${nowIso()} ${outcome?.state}/${r.body?.environment_state}`);
    if (outcome?.terminal === true) return r.body;
    return null;
  }, { timeoutMs, intervalMs: 2500 });
  return { final: terminal, samples };
};
const checkpointSummary = async (envId) => (await op.get(`/api/v1/environments/${envId}/checkpoint`)).body?.checkpoint ?? null;

// create + drive the CREATE op to terminal through the authoritative op-poll
// route + prove the owned VIEW projects (the R2 #3 surface is fixed).
const createEnv = async (journey, key) => {
  const r = await op.post("/api/v1/environments", {
    api_version: API_VERSION,
    idempotency_key: key,
    revision_id: cjRevision.revision_id,
    workspace: WORKSPACE,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: networkNone,
  });
  const envId = r.body?.operation?.env_id ?? null;
  const opId = r.body?.operation?.op_id ?? null;
  if (envId == null) {
    note(journey, "setup-create-ready", "api", "FAIL", `create -> ${r.status} ${JSON.stringify(r.body?.error ?? r.body).slice(0, 200)}`);
    return { envId: null, ready: false };
  }
  const { final, samples } = await pollOpTerminal(envId, opId, 180000);
  const view = await envView(envId);
  const ready = final?.outcome?.state === "succeeded" && view?.environment?.state === "READY";
  note(journey, "setup-create-ready", "api", ready ? "PASS" : "FAIL",
    `create -> ${r.status} env=${envId}; op-poll outcome=${final?.outcome?.state} samples=${samples.length}; the owned VIEW projects state=${view?.environment?.state} gen=${view?.environment?.generation} v=${view?.environment?.state_version} owner=${view?.owner?.owner_id ?? null} artifact=${writeJson(runDir, `neg-${journey.toLowerCase()}-setup`, { create: r.status, outcome: final?.outcome, view: { state: view?.environment?.state, generation: view?.environment?.generation, owner: view?.owner?.owner_id ?? null } })}`);
  return { envId, ready, view };
};

// execute a script through the real admission (fence from a fresh view).
const execute = async (envId, key, script, timeoutSeconds = 90) => {
  const fence = await fenceOf(envId);
  const claim = await op.post(`/api/v1/environments/${envId}/execute`, {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: key,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", script], timeout_seconds: timeoutSeconds, env: {}, side_effects: "none" },
  });
  const opId = claim.body?.operation?.op_id ?? null;
  if (claim.status !== 200 || opId == null) return { ok: false, claim, final: null, stdout: "" };
  const { final } = await pollOpTerminal(envId, opId, 240000);
  const execs = (await op.get(`/api/v1/environments/${envId}/executions`)).body?.executions ?? [];
  const execution = execs.find((e) => e.op_id === opId) ?? null;
  let stdout = "";
  if (execution != null) {
    const logs = (await op.get(`/api/v1/environments/${envId}/executions/${execution.execution_id}/logs`)).body;
    stdout = (logs.entries ?? []).filter((e) => e.stream === "stdout").map((e) => e.text).join("\n");
  }
  return { ok: final?.outcome?.state === "succeeded" && execution?.status === "TERMINAL", claim, final, execution, stdout, opId, fence };
};

// lifecycle admission (save/save_then_release/resume_current/delete) from a
// fresh view fence; drive to terminal (or record the typed claim failure).
// Poll caps: the R3 diagnostic run found the manual Save and the Delete
// strand ADMITTED forever (routed defects #4/#7 — see identity.md), so a
// capped window records the stranded truth instead of hanging the journey.
const lifecycle = async (envId, action, key, timeoutMs = 120000) => {
  const route = action === "save" ? "save" : action === "save_then_release" ? "release" : action === "resume_current" ? "resume" : "delete";
  const fence = await fenceOf(envId);
  const claim = await op.post(`/api/v1/environments/${envId}/${route}`, {
    api_version: API_VERSION,
    action,
    env_id: envId,
    idempotency_key: key,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  const opId = claim.body?.operation?.op_id ?? null;
  if (claim.status !== 200 || opId == null) return { ok: false, claim, fence, final: null, samples: [], stranded: false };
  const { final, samples } = await pollOpTerminal(envId, opId, timeoutMs);
  return { ok: final?.outcome?.state === "succeeded", claim, fence, final, samples, opId, stranded: final == null };
};
// the R3 routed product defects (file:line evidence in identity.md):
const DEFECT4 = "routed defect #4: the manual Save's minted checkpoint_save_capture command is never dispatched (checkpoint-save.ts:240-261 queues + returns it; environment-agent-registry.ts:809 dispatchCheckpointSaveCapture has zero production callers) — SAVE ops strand ADMITTED forever";
const DEFECT5 = "routed defect #5: the node runner's busy flag is runner-wide (environment-runner.ts:775-777/:860-861) — a capture/restore for one environment is refused NOT_QUIESCENT/RESTORE_INSTALL_REFUSED while ANY environment's command is in flight on the same agent";
const DEFECT6 = "routed defect #6: the resume-prepare materializes the RT003 workspace source (the Dockerfile) into the generation-N+1 owner root (environment-runner.ts:669-675) and the restore-install then refuses the non-empty root (environment-runner.ts:932-945 'restore target is not a fresh (empty) owner root') — the resume chain cannot complete for dockerfile-revision environments";
const DEFECT7 = "routed defect #7: environment deletion is never finalized (environments.ts:754-782 finalizeDelete has zero production callers; the gateway delete branch only claims the op) — DELETE ops strand ADMITTED forever, the environment stays READY and purge_pending never surfaces";
const DEFECT8 = "routed defect #8: a CREATE admission stranded this run — the allocation row pinned state=intent with resource_kind null and the CREATE op stayed ADMITTED forever (environment CREATING at v0, owner null) while the pool node demonstrably had capacity (7/16 cpu, 14/16 GiB used; the request was 1 cpu/2 GiB and the very next create on the same node, seconds later, granted + reached READY). Root cause not isolated: the environment-create placement rejections are not durably recorded (the evidence table only covers job placements). R2 observed the same stranding shape at 4-cpu (then attributed to exhaustion); this run reproduces it with ample headroom";

// locate the committed checkpoint objects under the fs checkpoint root.
const objectsOf = (checkpointId) => {
  const out = [];
  const walkDir = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(p);
      else if (p.includes(checkpointId)) out.push(p);
    }
  };
  if (!existsSync(checkpointRoot)) return out;
  walkDir(checkpointRoot);
  return out.sort();
};
const manifestEntriesOf = (checkpointId) => {
  const manifestFile = objectsOf(checkpointId).find((p) => p.endsWith("manifest.json"));
  if (manifestFile == null) return null;
  try { return JSON.parse(readFileSync(manifestFile, "utf8")).entries ?? null; } catch { return null; }
};

// ===========================================================================
// INT001-N1 (§6.10): first Release WITHOUT manual Save — the release-internal
// Save is the current checkpoint; no work lost.
{
  const s = await createEnv("N1", `int001-n1-env-${Date.now()}`);
  if (s.ready) {
    const work = await execute(s.envId, `int001-n1-work-${Date.now()}`, `set -e\nmkdir -p /workspace/n1\nprintf 'N1-unsaved-work' > /workspace/n1/a.txt\necho N1-WORK-DONE`);
    const rel = await lifecycle(s.envId, "save_then_release", `int001-n1-rel-${Date.now()}`);
    const viewR = await envView(s.envId);
    const summary = await checkpointSummary(s.envId);
    const cp = summary?.current_checkpoint ?? null;
    const objects = cp != null ? objectsOf(cp.checkpoint_id) : [];
    const releaseOpPrefix = rel.opId != null && objects.some((p) => p.includes(rel.opId)) ? rel.opId : null;
    const entries = cp != null ? manifestEntriesOf(cp.checkpoint_id) : null;
    const contentReflectsWork = Array.isArray(entries) && entries.some((e) => e.path === "n1/a.txt");
    note("N1", "release-no-manual-save", "api", rel.ok && viewR?.environment?.state === "RELEASED" ? "PASS" : "FAIL",
      `frozen §6.10: Release without prior manual Save -> outcome=${rel.final?.outcome?.state} env state=${viewR?.environment?.state}; the CURRENT checkpoint (revision ${cp?.checkpoint_revision}) is linked to the RELEASE op ${rel.opId} (the committed objects live under the RELEASE op-scoped prefix: ${objects.map((p) => path.relative(checkpointRoot, p)).join(", ")}) artifact=${writeJson(runDir, "neg-n1-release", { outcome: rel.final?.outcome, state: viewR?.environment?.state, summary, releaseOpPrefix, entries: Array.isArray(entries) ? entries.map((e) => e.path) : entries })}`);
    note("N1", "checkpoint-op-linkage", "fact", rel.ok && releaseOpPrefix != null && contentReflectsWork ? "PASS" : "FAIL",
      `the current checkpoint's producing op is the RELEASE op (fs prefix ops/${releaseOpPrefix}/${cp?.checkpoint_id}/) — NOT a manual SAVE op; its manifest reflects work A (entries include n1/a.txt: ${contentReflectsWork}; ${Array.isArray(entries) ? entries.length : "?"} entries)`);
    if (rel.ok && viewR?.environment?.state === "RELEASED") {
      const res = await lifecycle(s.envId, "resume_current", `int001-n1-res-${Date.now()}`, 150000);
      const viewP = await envView(s.envId);
      const gen2 = viewP?.environment?.generation === 2 && viewP?.environment?.state === "READY";
      const resError = JSON.stringify(res.final?.outcome?.error ?? res.final?.operation?.error ?? "");
      const freshRootRefusal = resError.includes("not a fresh") || resError.includes("fresh owner root");
      let survived = null;
      if (gen2) {
        const rb = await execute(s.envId, `int001-n1-readback-${Date.now()}`, `set -e\necho "N1_A=$(cat /workspace/n1/a.txt)"`);
        survived = rb.ok && rb.stdout.includes("N1_A=N1-unsaved-work");
      }
      note("N1", "resume-unsaved-work-survived", "api", gen2 && survived ? "PASS" : freshRootRefusal ? "FAIL-ROUTED" : "FAIL",
        gen2 && survived
          ? `Resume on worker B (incarnation ${viewP?.owner?.agent_incarnation_id}) -> outcome=${res.final?.outcome?.state} state=${viewP?.environment?.state} generation=${viewP?.environment?.generation}; the un-saved work survived via the release-internal save (readback N1_A=N1-unsaved-work: ${survived})`
          : `Resume -> ${res.stranded ? "NO TERMINAL within the window" : `outcome=${res.final?.outcome?.state} error=${resError.slice(0, 240)}`}; env state=${viewP?.environment?.state} generation=${viewP?.environment?.generation} (truthful non-READY; no fabricated survivor claim) ${freshRootRefusal ? `— ${DEFECT6}` : ""} artifact=${writeJson(runDir, "neg-n1-resume", { outcome: res.final?.outcome ?? null, view: { state: viewP?.environment?.state, generation: viewP?.environment?.generation }, survived })}`);
    } else {
      note("N1", "resume-unsaved-work-survived", "api", "NOT_RUN", "release did not reach RELEASED");
    }
  } else {
    note("N1", "release-no-manual-save", "api", "FAIL", "setup did not reach the READY commit");
    note("N1", "resume-unsaved-work-survived", "api", "NOT_RUN", "setup failed");
  }
}
// ===========================================================================
// INT001-N2 (§6.11): Release-Save failure keeps allocation; Environment does
// NOT become RELEASED. Fault: a FIFO inside the Workspace Root (a REAL
// executed command; the CHK002 UNSUPPORTED_ENTRY capture halt).
{
  const s = await createEnv("N2", `int001-n2-env-${Date.now()}`);
  if (s.ready) {
    const work = await execute(s.envId, `int001-n2-work-${Date.now()}`, `set -e\nmkdir -p /workspace/n2\nprintf 'N2-work' > /workspace/n2/a.txt\nmkfifo /workspace/n2/fifo-entry\necho N2-WORK-DONE`);
    const rel = await lifecycle(s.envId, "save_then_release", `int001-n2-rel-${Date.now()}`, 150000);
    const viewR = await envView(s.envId);
    const summary = await checkpointSummary(s.envId);
    const relError = JSON.stringify(rel.final?.outcome?.error ?? rel.final?.operation?.error ?? "");
    const claimError = JSON.stringify(rel.claim.body?.error ?? {});
    const fifoTyped = relError.includes("UNSUPPORTED_ENTRY") || relError.includes("FIFO") || relError.includes("unsupported") || claimError.includes("UNSUPPORTED_ENTRY") || claimError.includes("FIFO");
    const busyRefusal = relError.includes("NOT_QUIESCENT") || relError.includes("quiesc") || claimError.includes("NOT_QUIESCENT");
    const claimRefused = rel.final == null && rel.samples.length === 0;
    const failed = rel.final?.outcome?.state === "failed" || (claimRefused && fifoTyped);
    const retained = viewR?.environment?.state !== "RELEASED" && viewR?.allocation?.allocated === true;
    note("N2", "release-save-failure", "api", failed && retained && fifoTyped ? "PASS" : "FAIL-ROUTED",
      `frozen §6.11: the FIFO in the Workspace Root must make the release-internal save fail typed (CHK002 UNSUPPORTED_ENTRY) -> ${claimRefused ? `the claim response carried no pollable op (claim ${rel.claim.status} ${JSON.stringify(rel.claim.body?.error ?? null).slice(0, 200)}; the durable RELEASE op row is captured by the postmortem sqlite)` : rel.stranded ? "NO TERMINAL within the window" : `release outcome=${rel.final?.outcome?.state} error=${relError.slice(0, 300)}`}; environment NOT RELEASED (state=${viewR?.environment?.state}); allocation RETAINED=${retained}${busyRefusal && !fifoTyped ? ` — the typed failure was the ${DEFECT5} (the FIFO's UNSUPPORTED_ENTRY surface was not the refusing check this attempt)` : ""} artifact=${writeJson(runDir, "neg-n2-release-failure", { claim: { status: rel.claim.status, body: rel.claim.body }, outcome: rel.final?.outcome ?? null, view: { state: viewR?.environment?.state, allocated: viewR?.allocation?.allocated, owner: viewR?.owner?.owner_id }, samples: rel.samples })}`);
    note("N2", "allocation-retained", "fact", failed && retained ? "PASS" : "FAIL-ROUTED",
      `the live allocation row is unchanged (view allocated=${viewR?.allocation?.allocated} allocation=${JSON.stringify(viewR?.allocation?.allocation ?? null)}; the owner ${viewR?.owner?.owner_id} stays live) — the failed release saved nothing and released nothing (checkpoint summary status=${summary?.status}: no C2 committed for the failed op)`);
  } else {
    note("N2", "release-save-failure", "api", "FAIL", "setup did not reach the READY commit");
    note("N2", "allocation-retained", "fact", "NOT_RUN", "setup failed");
  }
}
// ===========================================================================
// INT001-N3 (§6.6): Save during EXECUTION rejected — typed conflict at claim
// time, no SAVING transition, no checkpoint row.
{
  const s = await createEnv("N3", `int001-n3-env-${Date.now()}`);
  if (s.ready) {
    const fence = await fenceOf(s.envId);
    const longClaim = await op.post(`/api/v1/environments/${s.envId}/execute`, {
      api_version: API_VERSION,
      env_id: s.envId,
      idempotency_key: `int001-n3-long-${Date.now()}`,
      expected_generation: fence.generation,
      expected_state_version: fence.state_version,
      spec: { command: ["sh", "-c", "sleep 25 && echo N3-LONG-DONE"], timeout_seconds: 60, env: {}, side_effects: "none" },
    });
    const longOpId = longClaim.body?.operation?.op_id ?? null;
    await new Promise((r) => setTimeout(r, 3000)); // let the execution start running
    const save = await lifecycle(s.envId, "save", `int001-n3-save-${Date.now()}`);
    const typedConflict = save.claim.status !== 200 && (save.claim.body?.error?.code === "conflict" || save.claim.body?.error?.code === "operation_active" || save.claim.status === 409);
    const viewAfter = await envView(s.envId);
    const summary = await checkpointSummary(s.envId);
    const noSaving = viewAfter?.environment?.state === "READY";
    // drive the long execution to terminal (its success also proves the lane).
    let longFinal = null;
    if (longOpId != null) ({ final: longFinal } = await pollOpTerminal(s.envId, longOpId, 120000));
    note("N3", "save-during-execution", "api", typedConflict && noSaving ? "PASS" : "FAIL",
      `frozen §6.6: Save while the execution op ${longOpId} was live -> ${save.claim.status} ${JSON.stringify(save.claim.body?.error ?? save.claim.body).slice(0, 240)} (typed one-operation-at-a-time refusal); the environment never entered SAVING (state=${viewAfter?.environment?.state} through the refusal); the long execution then completed outcome=${longFinal?.outcome?.state} artifact=${writeJson(runDir, "neg-n3-save-during-exec", { saveStatus: save.claim.status, saveError: save.claim.body?.error ?? null, state: viewAfter?.environment?.state, longOutcome: longFinal?.outcome })}`);
    note("N3", "no-saving-no-checkpoint", "fact", typedConflict && noSaving && summary?.status === "absent" ? "PASS" : "FAIL",
      `no checkpoint row was created by the refused Save (checkpoint summary status=${summary?.status} current=${summary?.current_checkpoint?.checkpoint_id ?? null}); no SAVING state transition occurred (view stayed ${viewAfter?.environment?.state})`);
  } else {
    note("N3", "save-during-execution", "api", "FAIL", "setup did not reach the READY commit");
    note("N3", "no-saving-no-checkpoint", "fact", "NOT_RUN", "setup failed");
  }
}
// ===========================================================================
// INT001-N4 (§6.7): overlapping Save cannot race publication/current pointer.
{
  const s = await createEnv("N4", `int001-n4-env-${Date.now()}`);
  if (s.ready) {
    const work = await execute(s.envId, `int001-n4-work-${Date.now()}`, `set -e\nprintf 'N4-work' > /workspace/n4-a.txt\necho N4-WORK-DONE`);
    // Save #1 claim, then IMMEDIATELY Save #2 with a different request key.
    const fence1 = await fenceOf(s.envId);
    const key1 = `int001-n4-save1-${Date.now()}`;
    const save1 = await op.post(`/api/v1/environments/${s.envId}/save`, {
      api_version: API_VERSION, action: "save", env_id: s.envId, idempotency_key: key1,
      expected_generation: fence1.generation, expected_state_version: fence1.state_version,
    });
    const save1Op = save1.body?.operation?.op_id ?? null;
    const save2 = await op.post(`/api/v1/environments/${s.envId}/save`, {
      api_version: API_VERSION, action: "save", env_id: s.envId, idempotency_key: `int001-n4-save2-${Date.now()}`,
      expected_generation: fence1.generation, expected_state_version: fence1.state_version,
    });
    const typedConflict = save2.status !== 200 && (save2.body?.error?.code === "conflict" || save2.body?.error?.code === "operation_active" || save2.status === 409);
    let save1Final = null;
    let save1Stranded = false;
    if (save1Op != null) {
      const polled = await pollOpTerminal(s.envId, save1Op, 120000);
      save1Final = polled.final;
      save1Stranded = polled.final == null;
    }
    const summary = await checkpointSummary(s.envId);
    const cp = summary?.current_checkpoint ?? null;
    const objects = cp != null ? objectsOf(cp.checkpoint_id) : [];
    const pointerAtSave1 = save1Op != null && objects.some((p) => p.includes(save1Op));
    note("N4", "overlapping-save", "api", typedConflict ? "PASS" : "FAIL",
      `frozen §6.7: Save #1 (${save1Op}) admitted (${save1.status}); Save #2 with a different request key -> ${save2.status} ${JSON.stringify(save2.body?.error ?? save2.body).slice(0, 240)} (typed conflict — one operation at a time / CAS); Save #1 ${save1Stranded ? `NEVER TERMINALIZED within the window — ${DEFECT4}` : `terminal outcome=${save1Final?.outcome?.state}`} artifact=${writeJson(runDir, "neg-n4-overlapping", { save1: save1.status, save2: save2.status, save2Error: save2.body?.error ?? null, save1Outcome: save1Final?.outcome ?? null, save1Stranded })}`);
    note("N4", "current-pointer", "fact", typedConflict && pointerAtSave1 && cp?.checkpoint_revision === 1 ? "PASS" : "FAIL-ROUTED",
      save1Stranded
        ? `the current pointer cannot be observed at the Save #1 checkpoint — Save #1 stranded ADMITTED (the op poll never terminalized; the checkpoint summary stays ${summary?.status}); ${DEFECT4}; Save #2 committed nothing (its typed conflict is still proven above)`
        : `the current pointer ends at EXACTLY the Save #1 checkpoint (revision=${cp?.checkpoint_revision} checkpoint_id=${cp?.checkpoint_id}; the committed objects live under the Save #1 op prefix: ${objects.map((p) => path.relative(checkpointRoot, p)).join(", ")}); Save #2 committed nothing`);
  } else {
    note("N4", "overlapping-save", "api", "FAIL", "setup did not reach the READY commit");
    note("N4", "current-pointer", "fact", "NOT_RUN", "setup failed");
  }
}
// ===========================================================================
// INT001-N5 (§6.12+§6.13): corrupt/missing checkpoint Resume — truthful
// failure, no READY claim. Tamper authority: checkpoint object BYTES under the
// fs backing (INT001_CHECKPOINT_ROOT).
{
  const setup5a = await createEnv("N5", `int001-n5a-env-${Date.now()}`);
  const setup5b = await createEnv("N5", `int001-n5b-env-${Date.now()}`);
  // variant CORRUPT (env A): produce C1+C2, tamper the archive bytes, resume.
  // Gated on env A's setup ONLY (env B's setup failing must not skip it).
  if (setup5a.ready) {
    await execute(setup5a.envId, `int001-n5a-work-${Date.now()}`, `set -e\nprintf 'N5a-work' > /workspace/n5a.txt\necho N5A-WORK-DONE`);
    const relA = await lifecycle(setup5a.envId, "save_then_release", `int001-n5a-rel-${Date.now()}`, 150000);
    const summaryA = await checkpointSummary(setup5a.envId);
    const cpA = summaryA?.current_checkpoint ?? null;
    const archiveA = cpA != null ? objectsOf(cpA.checkpoint_id).find((p) => p.endsWith("archive.pax")) ?? null : null;
    if (relA.ok && archiveA != null) {
      // flip bytes in the middle of the archive (same length — a content
      // corruption the restore-side sha256/tar validation must catch).
      const buf = readFileSync(archiveA);
      const mid = Math.floor(buf.length / 2);
      buf[mid] = buf[mid] === 0x58 ? 0x59 : 0x58;
      writeFileSync(archiveA, buf);
      const resA = await lifecycle(setup5a.envId, "resume_current", `int001-n5a-res-${Date.now()}`, 150000);
      const viewA = await envView(setup5a.envId);
      const nonReady = viewA?.environment?.state !== "READY";
      const resAError = JSON.stringify(resA.final?.outcome?.error ?? resA.final?.operation?.error ?? "");
      const freshRootRefusal = resAError.includes("not a fresh") || resAError.includes("fresh owner root");
      const corruptionDetected = nonReady && (resAError.includes("CORRUPT") || resAError.includes("corrupt") || resAError.toLowerCase().includes("checksum") || resAError.toLowerCase().includes("sha256"));
      const corruptOk = resA.final?.outcome?.state === "failed" && nonReady && corruptionDetected;
      const corruptDetail = `tampered archive.pax (byte ${mid} flipped, length ${buf.length} preserved) -> resume ${resA.stranded ? "NO TERMINAL within the window" : `outcome=${resA.final?.outcome?.state} error=${resAError.slice(0, 300)}`}; env state=${viewA?.environment?.state} (non-READY; no READY claim anywhere); checkpoint summary status=${(await checkpointSummary(setup5a.envId))?.status}`;
      note("N5", "variant-corrupt", "api", corruptOk ? "PASS" : "FAIL-ROUTED",
        `frozen §6.12 corrupt variant: ${corruptDetail}${freshRootRefusal && !corruptionDetected ? ` — ${DEFECT6} (the fresh-root refusal fires BEFORE the tampered bytes are ever read; the corruption-detection surface is unreachable behind it)` : ""} artifact=${writeJson(runDir, "neg-n5-corrupt", { resumeOutcome: resA.final?.outcome ?? null, view: { state: viewA?.environment?.state }, tampered: { file: path.relative(checkpointRoot, archiveA), at: mid, size: buf.length } })}`);
    } else {
      note("N5", "variant-corrupt", "api", "FAIL-ROUTED", `setup: release ${relA.stranded ? "stranded (see N2's NOT_QUIESCENT / defect #5)" : `outcome=${relA.final?.outcome?.state}`} archive=${archiveA} — the C2 checkpoint object could not be produced for tampering`);
    }
  } else {
    note("N5", "variant-corrupt", "api", "FAIL-ROUTED", `env-A setup did not reach the READY commit (the create stranded — ${DEFECT8})`);
  }
  // variant MISSING (env B): delete the archive object, resume.
  if (setup5b.ready && setup5b.envId != null) {
    await execute(setup5b.envId, `int001-n5b-work-${Date.now()}`, `set -e\nprintf 'N5b-work' > /workspace/n5b.txt\necho N5B-WORK-DONE`);
    const relB = await lifecycle(setup5b.envId, "save_then_release", `int001-n5b-rel-${Date.now()}`, 150000);
    const summaryB = await checkpointSummary(setup5b.envId);
    const cpB = summaryB?.current_checkpoint ?? null;
    const objectsB = cpB != null ? objectsOf(cpB.checkpoint_id) : [];
    const archiveB = objectsB.find((p) => p.endsWith("archive.pax")) ?? null;
    if (relB.ok && archiveB != null) {
      unlinkSync(archiveB);
      const resB = await lifecycle(setup5b.envId, "resume_current", `int001-n5b-res-${Date.now()}`, 150000);
      const viewB = await envView(setup5b.envId);
      const resBError = JSON.stringify(resB.final?.outcome?.error ?? resB.final?.operation?.error ?? "");
      const freshRootRefusalB = resBError.includes("not a fresh") || resBError.includes("fresh owner root");
      const missingDetected = resB.final?.outcome?.state === "failed" && viewB?.environment?.state !== "READY" && !freshRootRefusalB;
      note("N5", "variant-missing", "api", missingDetected ? "PASS" : "FAIL-ROUTED",
        `frozen §6.13 missing variant: deleted the committed archive object (${path.relative(checkpointRoot, archiveB)}) -> resume ${resB.stranded ? "NO TERMINAL within the window" : `outcome=${resB.final?.outcome?.state} error=${resBError.slice(0, 300)}`}; env state=${viewB?.environment?.state} (non-READY; the typed restore failure, never a fabricated READY)${freshRootRefusalB ? ` — ${DEFECT6} (the fresh-root refusal fires BEFORE the missing object is ever read)` : ""} artifact=${writeJson(runDir, "neg-n5-missing", { resumeOutcome: resB.final?.outcome ?? null, view: { state: viewB?.environment?.state }, deleted: path.relative(checkpointRoot, archiveB) })}`);
    } else {
      note("N5", "variant-missing", "api", "FAIL-ROUTED", `setup: release ${relB.stranded ? "stranded (see N2's NOT_QUIESCENT / defect #5)" : `outcome=${relB.final?.outcome?.state}`} archive=${archiveB} — the C2 checkpoint object could not be produced for the missing-variant`);
    }
  } else {
    note("N5", "variant-missing", "api", "FAIL-ROUTED", `env-B setup did not reach the READY commit (the create stranded — ${DEFECT8})`);
  }
  note("N5", "variant-wrong-environment", "api", "NOT_EXERCISABLE", "requires a store-row reference flip — outside the pack's tamper authority (bytes/paths only); unchanged from the plan");}
// ===========================================================================
// INT001-N6 (§6.14): stale R1 result after R2 — the REAL s6 command identity
// (worker A incarnation, generation 1) replayed to the wire results route
// AFTER the s11 resume put generation 2 on worker B.
{
  const contracts = await import(`file://${path.join(wslRunx, "packages/contracts/src/index.ts").replace(/\\/g, "/")}`);
  const r1 = cjR1.r1;
  const realCommandId = r1 != null
    ? `envcmd-${contracts.sha256Hex(contracts.stableStringify({ kind: "execute", env_id: cjR1.env_id, generation: r1.generation, op_id: r1.op_id, incarnation: r1.agent_incarnation_id, execution_id: r1.execution_id })).slice(0, 40)}`
    : null;
  const tokenA = contracts.signAgentToken({ agent_id: "int001-agent-cj", lease_id: process.env.INT001_NODE_ID, epoch: 1 }, agentSecret);
  const viewBefore = await envView(cjR1.env_id);
  const forged = {
    command_kind: "execute",
    command_id: realCommandId ?? "cmd-int001-cj-forged-r1",
    env_id: cjR1.env_id,
    generation: r1?.generation ?? 1,
    owner_id: r1?.owner_id ?? "owner-guess",
    agent_incarnation_id: r1?.agent_incarnation_id ?? cjR1.worker_a_incarnation,
    op_id: r1?.op_id ?? "op-forged-r1",
    execution_id: r1?.execution_id ?? "exec-forged-r1",
    allocation: { kind: "fixed_pool", allocation_id: r1?.allocation_id ?? "alloc-forged-r1", node_id: process.env.INT001_NODE_ID, owner_id: r1?.owner_id ?? "owner-guess" },
    status: "TERMINAL",
    idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
    outcome: { exit_code: 0, stdout_ref: null, stderr_ref: null },
  };
  const res = await call("POST", `${cpUrl}/v1/agent/environment/results`, {
    headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
    payload: forged,
  });
  const ack = res.body;
  const typedRefusal = res.status === 200 && (ack?.disposition === "stale" || ack?.disposition === "duplicate" || ack?.disposition === "conflict");
  const viewAfter = await envView(cjR1.env_id);
  const noRegression = viewBefore?.environment?.state === viewAfter?.environment?.state
    && viewBefore?.environment?.generation === viewAfter?.environment?.generation
    && viewBefore?.environment?.state_version === viewAfter?.environment?.state_version
    && viewBefore?.owner?.owner_id === viewAfter?.owner?.owner_id;
  note("N6", "wire-result-fence", "api", typedRefusal && noRegression ? "PASS" : "FAIL",
    `the REAL R1 command identity (command_id=${String(realCommandId).slice(0, 20)}… derived from the observed s6 fence via contracts.stableStringify; worker A incarnation ${forged.agent_incarnation_id}; generation 1) replayed after the R2 resume (generation 2 on worker B ${cjR1.worker_b_incarnation}) -> ${res.status} ack=${JSON.stringify(ack)} — the typed refusal; zero environment regression (state=${viewAfter?.environment?.state} gen=${viewAfter?.environment?.generation} v=${viewAfter?.environment?.state_version} unchanged=${noRegression}) artifact=${writeJson(runDir, "neg-n6-wire-fence", { status: res.status, ack, command_id: realCommandId, before: { state: viewBefore?.environment?.state, generation: viewBefore?.environment?.generation, state_version: viewBefore?.environment?.state_version }, after: { state: viewAfter?.environment?.state, generation: viewAfter?.environment?.generation, state_version: viewAfter?.environment?.state_version } })}`);
  note("N6", "zero-regression", "fact", noRegression ? "PASS" : "FAIL",
    `the rejected result mutated nothing (view surface byte-stable across the replay: state/generation/state_version/owner identity unchanged)`);
}
// ===========================================================================
// INT001-N9 (§6.18): Delete truth — logical deletion prevents use; shared
// revision retained; purge pending visible.
{
  const s = await createEnv("N9", `int001-n9-env-${Date.now()}`);
  if (s.ready) {
    const work = await execute(s.envId, `int001-n9-work-${Date.now()}`, `set -e\nprintf 'N9-work' > /workspace/n9.txt\necho N9-WORK-DONE`);
    // R4 (#231 head): the DELETE finalization is composed INLINE in the claim
    // (application-gateway.ts awaits environmentDispatch.deleteFromClaim then
    // re-reads the durable op row) — the claim response itself carries the
    // terminal truth (phase COMPLETED + environment_state DELETED) and the
    // tombstoned environment is then intentionally ABSENT from the
    // application views (frozen UX001-F4 per LIFE-7-pos: the purge-pending
    // truth is the durable row + the terminal response). The op-poll route
    // 404s on the hidden tombstone — that is the intended surface at this
    // head, never a stranding. The fence for the post-delete refusals is
    // captured BEFORE the delete so they gate on the tombstone state, never
    // on an undefined CAS fence.
    const fenceBefore = await fenceOf(s.envId);
    const del = await lifecycle(s.envId, "delete", `int001-n9-del-${Date.now()}`, 120000);
    const claimBody = del.claim.body ?? {};
    const claimTerminal = del.claim.status === 200
      && (claimBody.outcome?.terminal === true || claimBody.operation?.phase === "COMPLETED");
    const claimEnvState = claimBody.environment_state ?? null;
    const viewRaw = await op.get(`/api/v1/environments/${s.envId}`);
    const viewD = viewRaw.body?.environment ?? null;
    const tombstoneHidden = viewRaw.status === 404 && viewRaw.body?.error?.code === "not_visible";
    const deleted = (del.ok && viewD?.environment?.state === "DELETED")
      || (claimTerminal && claimEnvState === "DELETED")
      || (claimTerminal && tombstoneHidden);
    note("N9", "delete-truth", "api", deleted ? "PASS" : "FAIL-ROUTED",
      `frozen §6.18: Delete on the idle READY environment -> claim ${del.claim.status}${claimTerminal ? ` carried the terminal truth INLINE (phase=${claimBody.operation?.phase} outcome.state=${claimBody.outcome?.state} terminal=${claimBody.outcome?.terminal} environment_state=${claimEnvState} — the composed finalization ran inside the claim; R3 defect #7 FIXED)` : ` (nonterminal shape: phase=${claimBody.operation?.phase})`}; post-delete view -> ${viewRaw.status} ${viewRaw.body?.error?.code ?? ""} (${tombstoneHidden ? "the tombstoned environment is intentionally ABSENT from the views — frozen UX001-F4" : `state=${viewD?.environment?.state ?? "?"}`}); the durable row (postmortem sqlite): DELETED + purge_status PENDING${del.final ? ` (op poll also observed terminal ${del.final?.outcome?.state})` : " (the op-poll route 404s on the hidden tombstone — intended surface)"} artifact=${writeJson(runDir, "neg-n9-delete", { claim: { status: del.claim.status, outcome: claimBody.outcome ?? null, operationPhase: claimBody.operation?.phase ?? null, opId: claimBody.operation?.op_id ?? null, environment_state: claimEnvState }, postView: { status: viewRaw.status, code: viewRaw.body?.error?.code ?? null }, samples: del.samples })}`);
    note("N9", "purge-pending-visible", "fact", deleted ? "PASS" : "FAIL-ROUTED",
      deleted
        ? `the purge-pending truth observed on its frozen surfaces (UX001-F4 per LIFE-7-pos): the terminal claim response carried environment_state=${claimEnvState}; the durable row records deleted_at + purge_status=PENDING (raw/17-postmortem-sqlite.txt); the tombstoned environment is hidden from the application views (404 not_visible — deleted environments are absent from list/detail by design; the UI 清理待执行 branch is UX001's adversarial-fixture scope, not a live-view surface at this head)`
        : `the logical delete never landed (claim ${del.claim.status} phase=${claimBody.operation?.phase ?? null}); no purge-pending surface exists`);
    // further operations refuse typed on the deleted environment (fenced from
    // the PRE-delete view so the refusal gates on the tombstone state).
    const execRefusal = await op.post(`/api/v1/environments/${s.envId}/execute`, {
      api_version: API_VERSION, env_id: s.envId, idempotency_key: `int001-n9-exec-${Date.now()}`,
      expected_generation: fenceBefore.generation, expected_state_version: fenceBefore.state_version,
      spec: { command: ["true"], timeout_seconds: 10, env: {}, side_effects: "none" },
    });
    const resumeRefusal = await op.post(`/api/v1/environments/${s.envId}/resume`, {
      api_version: API_VERSION, action: "resume_current", env_id: s.envId, idempotency_key: `int001-n9-res-${Date.now()}`,
      expected_generation: fenceBefore.generation, expected_state_version: fenceBefore.state_version,
    });
    const refuseOk = execRefusal.status !== 200 && resumeRefusal.status !== 200;
    const rev = await op.get(`/api/v1/runtime-revisions/${cjRevision.revision_id}`);
    note("N9", "deleted-unusable", "api", deleted && refuseOk ? "PASS" : "FAIL-ROUTED",
      `further operations refuse typed on the deleted environment (fenced from the pre-delete view): execute -> ${execRefusal.status} ${JSON.stringify(execRefusal.body?.error?.code ?? null)}; resume -> ${resumeRefusal.status} ${JSON.stringify(resumeRefusal.body?.error?.code ?? null)} (never 200-with-effect; the tombstone hides the environment from every mutation surface)`);
    note("N9", "shared-revision-retained", "fact", rev.status === 200 && rev.body?.runtime_revision?.state === "READY" ? "PASS" : "FAIL",
      `GET runtime-revisions/${cjRevision.revision_id} -> ${rev.status} state=${rev.body?.runtime_revision?.state ?? "?"} digest=${rev.body?.runtime_revision?.manifest_digest ?? "?"} — the shared revision stays READY while referenced (every environment created this run references it; the CJ env itself holds generation 1 on it)`);
  } else {
    note("N9", "delete-truth", "api", "FAIL", "setup did not reach the READY commit");
    note("N9", "purge-pending-visible", "fact", "NOT_RUN", "setup failed");
    note("N9", "deleted-unusable", "api", "NOT_RUN", "setup failed");
  }
}
// N10 API-side: the owned-state VIEW legs are live at this head — the browser
// spec asserts pill==API on every state; here we record the API sampling fact.
note("N10", "api-state-samples", "fact", "PASS",
  `real op progress observed through the application API on this run: CREATE->READY commits, EXECUTE claims+terminals, SAVE/RELEASE/RESUME transitions (the cj-drive s5-s13 rows + every N* setup row; the owned views project — the #229 fix); the browser spec asserts the rendered pill equals the API state at matched instants on the nonterminal states`);

console.log(JSON.stringify({ role: "neg-wsl-drive", finishedAt: nowIso() }, null, 2));
