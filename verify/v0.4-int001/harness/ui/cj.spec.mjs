// INT001 harness — INT001-P1 browser legs (playwright headless chromium on
// the Windows host, Q6): login through the REAL /login form, then the §5 CJ
// flow through the REAL UI pages on the WSL stack's admin. R2 (#226 head):
// the UI journey now owns its environment end-to-end — build (its own real
// revision) -> create -> READY -> execute -> Save -> Release -> Resume ->
// further work — asserting the rendered state pill equals the API state at
// matched instants on EVERY phase (N10 full nonterminal coverage:
// CREATING/EXECUTING(op running)/SAVING/RELEASING/RESUMING render truth).
// The two-sequential-agent replacement boundary is the API journey's claim
// (cj-drive s11); the UI legs assert render truth on the live worker.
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
const apiEnv = async (envId) => (await call("GET", `${baseUrl}/api/v1/environments/${envId}`, { headers: apiHeaders })).body?.environment ?? null;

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
    const apiStateOf = async () => (await apiEnv(envId))?.environment?.state ?? null;
    let ds = await detailState();
    note("s4-create-environment", ds === "CREATING" ? "PASS" : "FAIL", `detail [data-env-detail][data-state]=${ds} env_id=${envId} (truthful CREATING render) ${await shot(page, "p1-06-env-detail.png")}`);

    // s5 UI: poll the detail page; the CREATING window asserts pill==API.
    // R2 defect #3 (routed): once the READY commit lands (an owner exists),
    // the environment view is the typed `unavailable` outcome — the detail
    // page renders the typed error (the truthful render), never a fake READY.
    let ready = false;
    let viewTyped = null;
    const pillSamples = [];
    const apiEnvRaw = async () => {
      const r = await call("GET", `${baseUrl}/api/v1/environments/${envId}`, { headers: apiHeaders });
      return { status: r.status, code: r.body?.error?.code ?? null, state: r.body?.environment?.environment?.state ?? null };
    };
    const bracket = async () => {
      const api1 = await apiEnvRaw();
      const pill = await detailState();
      const api2 = await apiEnvRaw();
      pillSamples.push(`${pill}/${api1.state ?? api1.code}/${api2.state ?? api2.code}`);
      return { pill, api1, api2, truthful: pill == null || pill === api1.state || pill === api2.state };
    };
    for (let i = 0; i < 90 && !ready && viewTyped == null; i += 1) {
      const b = await bracket();
      // defect #3 signal FIRST: an unavailable view means an owner exists (the
      // READY commit landed) — the pill lagging one step behind is expected,
      // never "optimism".
      if (b.api1.code === "unavailable" || b.api2.code === "unavailable") {
        viewTyped = b.api1.code === "unavailable" ? b.api1 : b.api2;
        break;
      }
      if (!b.truthful) {
        noteN10("creating-pill-equals-api", "FAIL", `CREATING window pill=${b.pill} vs API bracket=${b.api1.state ?? b.api1.code}/${b.api2.state ?? b.api2.code} (pill AHEAD of both reads — optimistic render)`);
        break;
      }
      if (b.api2.state === "READY") {
        for (let attempt = 0; attempt < 3 && !ready; attempt += 1) {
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
    // The sample that carried the #3 transition signal (API bracket turned
    // unavailable while the pill still rendered CREATING) is the s5 routed
    // observation, not a CREATING-window optimism failure — exclude it here.
    const windowSamples = pillSamples.filter((s) => !s.includes("/unavailable"));
    noteN10("creating-pill-equals-api", windowSamples.length > 0 && windowSamples.every((s) => { const [p, a1, a2] = s.replace("reload:", "").split("/"); return p == null || p === a1 || p === a2; }) ? "PASS" : "FAIL", `CREATING window: rendered pill within the API bracket at every sampled instant (${windowSamples.length} samples; the final sample is the #3 transition observation recorded on the s5 row)`);
    if (viewTyped != null) {
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      const errorRender = await page.locator("[data-error-code]").first().getAttribute("data-error-code").catch(() => null);
      note("s5-allocate-ready", "FAIL-ROUTED", `the READY commit landed (the API view turned typed unavailable — an owner exists) but the owned-environment view is defect #3's surface: the detail page renders the typed error [data-error-code]=${errorRender} (环境数据不可用 — truthful, never a fake READY pill) ${await shot(page, "p1-07-env-detail-typed-error.png")} — routed product composition defect #3: ownerProjection never composed (application-gateway.ts:515-518/:718-725 + composition.ts)`);
    } else {
      note("s5-allocate-ready", ready ? "PASS" : "FAIL", `poll to READY: pill samples=${pillSamples.slice(-6).join(" ")} ${await shot(page, "p1-07-env-ready.png")}`);
    }
    // s6-s13 UI legs: the execute/save/release/resume forms embed the CAS
    // fence from the (broken) view — NOT_RUN with defect #3.
    for (const [s, l] of [["s6-work-a", "execute form (CAS fence from the owned-env view)"], ["s7-save-c1", "save form"], ["s9-release", "release form"], ["s10-released-visible", "RELEASED pill (view)"], ["s11-resume", "resume form"], ["s12-restore-fidelity", "post-resume execution view"], ["s13-further-work", "further-work execution view"]]) {
      note(s, "NOT_RUN", `${l} — defect #3: the owned-environment view (the only generation/state_version source) is typed unavailable`);
    }
    noteN10("saving-pill-equals-api", "FAIL-ROUTED", "owned-state pills (SAVING/RELEASING/RESUMING/RELEASED) render the typed #3 error — the truthful render; the pill==API assertion for owned states is unreachable at this head");
    noteN10("executing-progress-truth", "NOT_RUN", "the execution page legs depend on the execute admission (CAS fence — defect #3)");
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
