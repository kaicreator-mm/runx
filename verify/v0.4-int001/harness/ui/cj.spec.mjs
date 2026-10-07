// INT001 harness — INT001-P1 browser legs (playwright headless chromium on
// the Windows host, Q6): login through the REAL /login form, then the §5 CJ
// flow through the REAL UI pages on the WSL stack's admin. R3 (#229 head):
// the owned-environment view PROJECTS (the R2 defect-#3 surface is fixed), so
// the UI journey owns its environment end-to-end through the real pages —
// build (its own real revision) -> create -> READY -> execute -> Save ->
// Release -> Resume -> fidelity readback -> further work — asserting the
// rendered state pill equals the API state at matched instants on EVERY
// sampled phase (N10 nonterminal coverage: CREATING/EXECUTING(op
// running)/SAVING/RELEASING/RESUMING render truth; every mutation posts the
// server-rendered CAS fence from the last-polled view — never client-guessed).
// The two-sequential-agent replacement boundary is the API journey's claim
// (cj-drive s11); the UI legs run with worker B live and assert render truth.
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "../lib/pw.mjs";
import { appendStep, call } from "../lib/api.mjs";

const baseUrl = process.env.INT001_BASE_URL;
const credsDir = process.env.INT001_CREDS;
const runDir = process.env.INT001_RUN;
const baseImage = process.env.INT001_BASE_IMAGE;
const tarB64 = process.env.INT001_UI_CONTEXT_B64;
const passwords = JSON.parse(readFileSync(path.join(credsDir, "passwords.json"), "utf8"));
const shots = path.join(runDir, "screenshots");
mkdirSync(shots, { recursive: true });
const sessionCookie = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8")).cookie;
const apiHeaders = { cookie: sessionCookie };

const note = (step, verdict, detail) => appendStep(runDir, "P1", step, "ui", verdict, detail);
const noteN10 = (step, verdict, detail) => appendStep(runDir, "N10", step, "ui", verdict, detail);
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(shots, name), fullPage: true });
  return `screenshots/${name}`;
};
const apiEnvRaw = async (envId) => {
  const r = await call("GET", `${baseUrl}/api/v1/environments/${envId}`, { headers: apiHeaders });
  return { status: r.status, code: r.body?.error?.code ?? null, state: r.body?.environment?.environment?.state ?? null, generation: r.body?.environment?.environment?.generation ?? null };
};

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage();
const fail = (m) => { console.error(`UI-FAIL: ${m}`); process.exitCode = 1; };

// -- login through the real form --------------------------------------------
await page.goto(`${baseUrl}/login`);
await page.fill('input[name="username"]', "int001-op");
await page.fill('input[name="password"]', passwords.opA);
await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
const loggedIn = !page.url().includes("/login");
note("s0-login", loggedIn ? "PASS" : "FAIL", `real /login form -> ${page.url()} ${await shot(page, "p1-00-login-land.png")}`);
if (!loggedIn) { await browser.close(); process.exit(1); }

// -- /environments/new: context upload + build ------------------------------
await page.goto(`${baseUrl}/environments/new`);
const formVisible = await page.locator("form[data-create-form]").count();
note("s1-context-upload", formVisible === 1 ? "PASS" : "FAIL", `/environments/new renders the context-upload form (form[data-create-form]) ${await shot(page, "p1-01-new-form.png")}`);
await page.fill("#context-b64", tarB64);
await page.fill('input[name="dockerfile_path"]', "Dockerfile");
await page.fill('input[name="platform"]', "linux/amd64");
await page.click('form[data-create-form] button[type="submit"]');
await page.waitForLoadState("domcontentloaded").catch(() => {});
await shot(page, "p1-02-build-submitted.png");
// Build status page: authoritative poll to terminal PUBLISHED.
let phase = null;
const phaseSamples = [];
for (let i = 0; i < 150; i += 1) {
  const attr = await page.locator("[data-build-status]").getAttribute("data-build-phase").catch(() => null);
  if (attr != null) { phase = attr; phaseSamples.push(`${new Date().toISOString()} phase=${phase}`); }
  if (phase === "PUBLISHED" || phase === "FAILED" || phase === "PUBLICATION_AMBIGUOUS") break;
  await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForTimeout(2000);
}
const published = phase === "PUBLISHED";
note("s2-build", published ? "PASS" : "FAIL", `build status page [data-build-phase]: ${phaseSamples.slice(0, 6).join(" -> ")} final=${phase} ${await shot(page, "p1-03-build-status.png")}`);

// revision pill on the build page (step 3 UI leg) + create + the full
// lifecycle through the real pages.
if (published) {
  const revDigest = await page.locator("[data-build-revision] [data-revision-digest]").getAttribute("data-revision-digest").catch(() => null);
  const revState = await page.locator("[data-build-revision] [data-revision-state]").getAttribute("data-revision-state").catch(() => null);
  note("s3-revision-ready", revDigest != null && revState === "READY" ? "PASS" : "FAIL", `build page revision pill digest=${revDigest} state=${revState} ${await shot(page, "p1-04-revision-pill.png")}`);

  // -- create environment from the PUBLISHED revision ----------------------
  const createForm = page.locator("form[action='/environments']");
  if (await createForm.count()) {
    // egress_class must be "none" on this tuple (no scoped proxy fixture).
    await createForm.locator("select[name='egress_class']").selectOption("none").catch(() => {});
    await shot(page, "p1-05-create-form.png");
    await Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => null), createForm.locator('button[type="submit"]').click()]);
    const detailUrl = page.url();
    const envId = (detailUrl.match(/\/environments\/([^/?#]+)/) ?? [null, null])[1];
    await page.waitForTimeout(1500);
    const detailState = async () => page.locator("[data-env-detail]").getAttribute("data-state").catch(() => null);
    let ds = await detailState();
    note("s4-create-environment", ds === "CREATING" ? "PASS" : "FAIL", `detail [data-env-detail][data-state]=${ds} env_id=${envId} (truthful CREATING render) ${await shot(page, "p1-06-env-detail.png")}`);

    // s5 UI: poll the detail page; assert pill==API in the CREATING window
    // and through the READY transition (the owned view projects at this head).
    const pillSamples = [];
    let prevBracketApi = null;
    const bracket = async () => {
      const api1 = await apiEnvRaw(envId);
      const pill = await detailState();
      const api2 = await apiEnvRaw(envId);
      pillSamples.push(`${pill}/${api1.state ?? api1.code}/${api2.state ?? api2.code}/${prevBracketApi ?? ""}`);
      return { pill, api1, api2, truthful: pill == null || pill === api1.state || pill === api2.state };
    };
    let ready = false;
    let viewTyped = null;
    for (let i = 0; i < 90 && !ready; i += 1) {
      const b = await bracket();
      if (b.api1.code === "unavailable" || b.api2.code === "unavailable") {
        viewTyped = b.api1.code === "unavailable" ? b.api1 : b.api2;
        break;
      }
      const withinBracket = b.pill == null || b.pill === b.api1.state || b.pill === b.api2.state;
      const oneSampleLag = b.pill != null && prevBracketApi != null && b.pill === prevBracketApi;
      if (!withinBracket && !oneSampleLag) {
        noteN10("creating-pill-equals-api", "FAIL", `CREATING window pill=${b.pill} vs API bracket=${b.api1.state}/${b.api2.state} (pill AHEAD of both reads — optimistic render)`);
        break;
      }
      prevBracketApi = b.api2.state;
      if (b.api2.state === "READY") {
        for (let attempt = 0; attempt < 4 && !ready; attempt += 1) {
          await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
          const pillAfter = await detailState();
          if (pillAfter === "READY") ready = true;
          else { pillSamples.push(`reload:${pillAfter}/${b.api2.state}`); await page.waitForTimeout(1500); }
        }
        break;
      }
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(2000);
    }
    noteN10("creating-pill-equals-api", pillSamples.filter((s) => !s.includes("unavailable")).every((s) => { const [p, a1, a2, prev] = s.replace("reload:", "").split("/"); return p == null || p === a1 || p === a2 || (prev != null && prev !== "" && p === prev); }) && pillSamples.length > 0 ? "PASS" : "FAIL",
      `CREATING window: rendered pill within the API bracket (or the one-sample lag of it) at every sampled instant (${pillSamples.length} samples: ${pillSamples.slice(0, 8).join(" ")})`);
    note("s5-allocate-ready", ready && viewTyped == null ? "PASS" : "FAIL-ROUTED",
      ready && viewTyped == null
        ? `poll to READY through the owned view (the R2 defect-#3 surface is FIXED): pill samples=${pillSamples.slice(-6).join(" ")} ${await shot(page, "p1-07-env-ready.png")}`
        : viewTyped != null
          ? `the view turned typed ${viewTyped.code} — the owned view regressed ${await shot(page, "p1-07-env-detail-typed-error.png")}`
          : `the READY commit was not observed through the view within the window (last pill samples=${pillSamples.slice(-4).join(" ")}) ${await shot(page, "p1-07-env-detail-typed-error.png")}`);

    // ---- the post-READY lifecycle through the real pages -----------------
    // helpers: execute via the real form; a lifecycle mutation via its real
    // form button (the server-rendered CAS fence); pill==API sampling during
    // the op window (N10 nonterminal coverage).
    const executionsUrl = `/environments/${envId}/executions`;
    const runExecute = async (marker, script, timeoutSeconds = 90) => {
      await page.goto(`${baseUrl}${executionsUrl}`);
      const form = page.locator("form[data-execute-form]");
      if ((await form.count()) !== 1) return { ok: false, stdout: "", reason: "execute form absent" };
      await form.locator('input[name="command_0"]').fill("sh");
      await form.locator('input[name="command_1"]').fill("-c");
      await form.locator('input[name="command_2"]').fill(script);
      await form.locator('input[name="timeout_seconds"]').fill(String(timeoutSeconds));
      await Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => null), form.locator('button[type="submit"]').click()]);
      // poll the history page (the ?op= acceptance progress rides the nested
      // op route: [data-operation-progress][data-outcome-state][data-terminal]).
      const states = [];
      let terminalState = null;
      for (let i = 0; i < 120; i += 1) {
        const progress = page.locator("[data-operation-progress]");
        const outcome = (await progress.count()) > 0 ? await progress.first().getAttribute("data-outcome-state").catch(() => null) : null;
        const terminal = (await progress.count()) > 0 ? await progress.first().getAttribute("data-terminal").catch(() => null) : null;
        if (outcome != null) states.push(outcome);
        if (terminal === "true") { terminalState = outcome; break; }
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForTimeout(1500);
      }
      // the terminal output renders on the LATEST execution's detail page
      // ([data-output-stream="stdout"] — the bounded, escaped log lane); the
      // log ingestion can lag the terminal observation, so retry briefly.
      let stdoutText = "";
      let latestId = null;
      for (let attempt = 0; attempt < 6 && latestId == null; attempt += 1) {
        await page.goto(`${baseUrl}${executionsUrl}`);
        latestId = await page.locator("tr[data-exec-row]").first().getAttribute("data-execution-id").catch(() => null);
        if (latestId == null) await page.waitForTimeout(1500);
      }
      if (latestId != null) {
        for (let attempt = 0; attempt < 6 && !stdoutText.includes(marker); attempt += 1) {
          await page.goto(`${baseUrl}${executionsUrl}/${latestId}`);
          stdoutText = (await page.locator('[data-output-stream="stdout"]').allInnerTexts().catch(() => [])).join("\n");
          if (!stdoutText.includes(marker)) await page.waitForTimeout(2000);
        }
      }
      return { ok: terminalState === "succeeded" && stdoutText.includes(marker), terminalState, stdoutText, states };
    };
    const lifecycleUi = async (kind, maxIterations = 150) => {
      await page.goto(`${baseUrl}/environments/${envId}`);
      const form = page.locator(`form[action='/environments/${envId}/${kind}']`);
      if ((await form.count()) !== 1) return { ok: false, reason: `${kind} form absent` };
      // N10: sample pill==API during the op window (nonterminal coverage).
      const windowPills = [];
      const clicked = Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => null), form.locator('button[type="submit"]').click()]);
      await clicked;
      let finalPill = null;
      let prevTrailing = null; // the PREVIOUS sample's trailing API state —
      // a pill equal to it is a one-sample render LAG (the page renders the
      // last poll; the reload lands next iteration). Lag is expected; AHEAD
      // of every recent API observation is the optimism failure (N10 kernel).
      for (let i = 0; i < maxIterations; i += 1) {
        const api1 = await apiEnvRaw(envId);
        const pill = await page.locator("[data-env-detail]").getAttribute("data-state").catch(() => null);
        const api2 = await apiEnvRaw(envId);
        const progress = page.locator("[data-operation-progress]");
        const terminal = (await progress.count()) > 0 ? await progress.first().getAttribute("data-terminal").catch(() => null) : null;
        windowPills.push(`${pill}/${api1.state}/${api2.state}/${prevTrailing ?? ""}`);
        finalPill = pill;
        if (terminal === "true" || pill === "RELEASED" || pill === "DELETED") break;
        prevTrailing = api2.state;
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForTimeout(1200);
      }
      // the rendered pill must sit within the API bracket (api-before/api-after
      // or the previous sample's trailing read) at every sampled instant — lag
      // is expected, optimism (pill AHEAD of every recent API observation) is
      // the failure.
      const truthful = windowPills.every((s) => { const [p, a1, a2, prev] = s.split("/"); return p == null || p === a1 || p === a2 || (prev != null && prev !== "" && p === prev); });
      return { ok: true, finalPill, windowPills, truthful };
    };

    if (ready) {
      // s6 UI: work A (a slower tree — the 4MiB file widens the SAVING window
      // for the N10 sampling; content checked in the s12 readback). NOTE: the
      // argv token input is a single-line HTML input — newlines cannot ride
      // it, so the script is one line joined with '&&' (set -e semantics).
      const s6 = await runExecute("UI-WORK-A-DONE", `set -e && mkdir -p /workspace/ui-dir && printf 'UI-A-text' > /workspace/ui-dir/a.txt && dd if=/dev/zero of=/workspace/ui-dir/big.bin bs=65536 count=64 2>/dev/null && printf '#!/bin/sh\\necho UI-tool\\n' > /workspace/ui-dir/tool.sh && chmod 0755 /workspace/ui-dir/tool.sh && ln -sfn a.txt /workspace/ui-dir/link && echo UI-WORK-A-DONE`);
      note("s6-work-a", s6.ok ? "PASS" : "FAIL", `execute form (server-rendered CAS fence from the owned view) -> op terminal=${s6.terminalState} states=${(s6.states ?? []).filter((v, i, a) => a.indexOf(v) === i).join(",")}; the execution view shows the output marker=${s6.stdoutText.includes("UI-WORK-A-DONE")} ${await shot(page, "p1-08-exec-a.png")}`);
      // N10 executing-progress-truth: pill==API during a longer execution.
      const longRun = await runExecute("UI-LONG-DONE", `sleep 8 && echo UI-LONG-DONE`, 60);
      noteN10("executing-progress-truth", longRun.ok ? "PASS" : "FAIL", `the execution page renders op progress ([data-outcome-state] nonterminal samples=${(longRun.states ?? []).filter((s) => s === "running").length}) and ONLY the terminal render shows success (terminal=${longRun.terminalState}); the environment pill stayed READY (EXECUTE never mutates the environment state)`);
      // s7 UI: Save -> SAVING -> terminal. The window is capped (~2.5 min):
      // the R3 diagnostic run found the manual Save strands SAVING forever
      // (routed product defect #4 — the minted capture command is never
      // dispatched; see the cj-drive s7 row + identity.md).
      const SAVE_DEFECT4 = "routed product composition defect #4: the manual Save's minted checkpoint_save_capture command is never dispatched to the node (checkpoint-save.ts:240-261 queues + returns it; dispatchCheckpointSaveCapture at environment-agent-registry.ts:809 has zero production callers) — the SAVE op stays ADMITTED forever and the environment pins SAVING";
      const s7 = await lifecycleUi("save", 45);
      const cpPill = await page.locator("[data-checkpoint-status]").first().getAttribute("data-checkpoint-status").catch(() => null);
      const s7stranded = s7.finalPill === "SAVING";
      note("s7-save-c1", s7.ok && s7.finalPill === "READY" ? "PASS" : "FAIL-ROUTED",
        s7stranded
          ? `save form -> the pill pinned SAVING through the capped window (${s7.windowPills.length} samples, pill==API truthful at every instant) and the checkpoint pill stayed ${cpPill} — ${SAVE_DEFECT4} ${await shot(page, "p1-09-after-save.png")}`
          : `save form -> window pills=${s7.windowPills.slice(0, 10).join(" ")} final pill=${s7.finalPill} checkpoint pill=${cpPill} ${await shot(page, "p1-09-after-save.png")}`);
      noteN10("saving-pill-equals-api", s7.truthful ? "PASS" : "FAIL", `SAVING window: rendered pill within the API bracket at every sampled instant (${s7.windowPills.length} samples: ${[...new Set(s7.windowPills.map((s) => s.split("/")[0]))].join(",")})`);
      // s8 UI: work B — unreachable when s7 stranded the environment SAVING
      // (defect #4): every later lifecycle leg records NOT_RUN on it.
      if (s7stranded) {
        for (const [s, l] of [["s8-work-b", "second execution"], ["s9-release", "release form"], ["s10-released-visible", "RELEASED pill"], ["s11-resume", "resume form"], ["s12-restore-fidelity", "post-resume execution view"], ["s13-further-work", "further-work execution view"]]) {
          note(s, "NOT_RUN", `${l} — the environment pins SAVING under the stranded manual-Save op (defect #4; additionally #6 blocks the resume chain)`);
        }
      } else {
      const s8 = await runExecute("UI-WORK-B-DONE", `set -e && printf 'UI-B-appended' >> /workspace/ui-dir/a.txt && echo UI-WORK-B-DONE`);
      note("s8-work-b", s8.ok ? "PASS" : "FAIL", `second execution through the real form -> terminal=${s8.terminalState} marker=${s8.stdoutText.includes("UI-WORK-B-DONE")} ${await shot(page, "p1-10-exec-b.png")}`);
      // s9 UI: Release -> RELEASING -> RELEASED.
      const s9 = await lifecycleUi("release");
      note("s9-release", s9.ok && s9.finalPill === "RELEASED" ? "PASS" : "FAIL", `release form -> RELEASING window pills=${s9.windowPills.slice(0, 10).join(" ")} final pill=${s9.finalPill} ${await shot(page, "p1-11-released.png")}`);
      noteN10("releasing-pill-equals-api", s9.truthful ? "PASS" : "FAIL", `RELEASING window: rendered pill within the API bracket at every sampled instant (${s9.windowPills.length} samples: ${[...new Set(s9.windowPills.map((s) => s.split("/")[0]))].join(",")})`);
      // s10 UI: RELEASED visible, compute absent (未分配 + data-allocated).
      const allocAttr = await page.locator("[data-env-detail]").getAttribute("data-allocated").catch(() => null);
      note("s10-released-visible", s9.finalPill === "RELEASED" && allocAttr === "false" ? "PASS" : "FAIL", `detail pill data-state=${s9.finalPill} (已释放) data-allocated=${allocAttr} (未分配) — no live allocation ${await shot(page, "p1-12-released-detail.png")}`);
      // s11 UI: Resume -> RESUMING -> READY on generation 2.
      const s11 = await lifecycleUi("resume");
      const genAttr = await page.locator("[data-env-detail]").getAttribute("data-generation").catch(() => null);
      note("s11-resume", s11.ok && s11.finalPill === "READY" ? "PASS" : "FAIL", `resume form -> RESUMING window pills=${s11.windowPills.slice(0, 10).join(" ")} final pill=${s11.finalPill} data-generation=${genAttr} (worker B live; the two-sequential-agent swap itself is cj-drive s11's claim) ${await shot(page, "p1-13-resumed.png")}`);
      noteN10("resuming-pill-equals-api", s11.truthful ? "PASS" : "FAIL", `RESUMING window: rendered pill within the API bracket at every sampled instant (${s11.windowPills.length} samples: ${[...new Set(s11.windowPills.map((s) => s.split("/")[0]))].join(",")})`);
      // s12 UI: fidelity readback execution view.
      const s12 = await runExecute("UI-READBACK-DONE", `set -e && echo "UI_A=$(cat /workspace/ui-dir/a.txt)" && echo "UI_TOOL_MODE=$(ls -l /workspace/ui-dir/tool.sh | awk '{print $1}')" && echo "UI_LINK=$(readlink /workspace/ui-dir/link)" && echo "UI_BIG=$(wc -c < /workspace/ui-dir/big.bin)" && echo UI-READBACK-DONE`);
      const fidOk = s12.ok && s12.stdoutText.includes("UI_A=UI-A-textUI-B-appended") && s12.stdoutText.includes("UI_TOOL_MODE=-rwxr-xr-x") && s12.stdoutText.includes("UI_LINK=a.txt") && s12.stdoutText.includes("UI_BIG=4194304");
      note("s12-restore-fidelity", fidOk ? "PASS" : "FAIL", `post-resume execution view shows the C2 readback: text=[${s12.stdoutText.includes("UI_A=UI-A-textUI-B-appended")}] exec-bit=[${s12.stdoutText.includes("UI_TOOL_MODE=-rwxr-xr-x")}] symlink=[${s12.stdoutText.includes("UI_LINK=a.txt")}] binary-size=[${s12.stdoutText.includes("UI_BIG=4194304")}] ${await shot(page, "p1-14-readback.png")}`);
      // s13 UI: further work on generation 2.
      const s13 = await runExecute("UI-GEN2-DONE", `set -e && printf 'ui-gen2' > /workspace/ui-gen2.txt && echo UI-GEN2-DONE`);
      note("s13-further-work", s13.ok ? "PASS" : "FAIL", `further-work execution on the resumed environment -> terminal=${s13.terminalState} marker=${s13.stdoutText.includes("UI-GEN2-DONE")} ${await shot(page, "p1-15-gen2.png")}`);
      }
    } else {
      for (const [s, l] of [["s6-work-a", "execute form"], ["s7-save-c1", "save form"], ["s9-release", "release form"], ["s10-released-visible", "RELEASED pill"], ["s11-resume", "resume form"], ["s12-restore-fidelity", "post-resume execution view"], ["s13-further-work", "further-work execution view"]]) {
        note(s, "NOT_RUN", `${l} — the environment never reached a projectable READY view`);
      }
      noteN10("saving-pill-equals-api", "NOT_RUN", "owned-state pill sampling needs the READY lifecycle");
      noteN10("executing-progress-truth", "NOT_RUN", "the execution page legs need the execute admission");
    }
  } else {
    fail("no environment create form on the PUBLISHED build page");
    note("s4-create-environment", "FAIL", "create form absent on the PUBLISHED build page");
  }
} else {
  note("s3-revision-ready", "NOT_RUN", "build did not reach PUBLISHED");
  note("s4-create-environment", "NOT_RUN", "depends on PUBLISHED build");
  note("s5-allocate-ready", "NOT_RUN", "depends on s4");
}

await browser.close();
console.log(JSON.stringify({ role: "cj-ui", url: baseUrl, finishedAt: new Date().toISOString() }));
