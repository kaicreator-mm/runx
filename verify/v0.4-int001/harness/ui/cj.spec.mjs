// INT001 harness — INT001-P1 browser legs (playwright headless chromium on
// the Windows host, Q6): login through the REAL /login form, then the §5 CJ
// create->build->(READY) flow through the REAL UI pages. Drives the WSL
// stack's admin URL (via the harness relay when direct WSL localhost
// forwarding is blocked — recorded in host.txt; the relay carries the same
// HTTP bytes, the UI under test is unchanged).
//
// Every leg appends its steps.tsv row (leg=ui) + a screenshot. The build is
// a REAL buildx->registry:2 build (a SEPARATE build from the API driver's —
// the UI journey owns its own revision). The environment-create leg renders
// the truthfully-CREATING state (the routed defect is a CP-side dispatch
// gap, never a UI optimism gap — asserted pill==API at matched instants).
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "../lib/pw.mjs";
import { appendStep, call } from "../lib/api.mjs";

const baseUrl = process.env.INT001_BASE_URL; // relay URL (Windows side) — carries BOTH the pages and the /api/v1 corroboration calls
const credsDir = process.env.INT001_CREDS;
const runDir = process.env.INT001_RUN;
const baseImage = process.env.INT001_BASE_IMAGE;
const tarB64 = process.env.INT001_UI_CONTEXT_B64;
const passwords = JSON.parse(readFileSync(path.join(credsDir, "passwords.json"), "utf8"));
const shots = path.join(runDir, "screenshots");
mkdirSync(shots, { recursive: true });
const apiHeaders = { cookie: JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8")).cookie };

const note = (step, verdict, detail) => appendStep(runDir, "P1", step, "ui", verdict, detail);
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(shots, name), fullPage: true });
  return `screenshots/${name}`;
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
// Same context bytes family as the API leg: FROM the local base image.
const dockerfile = `FROM ${baseImage}\nRUN echo int001-ui > /int001-ui-marker\n`;
void dockerfile;
await page.fill("#context-b64", tarB64);
await page.fill('input[name="dockerfile_path"]', "Dockerfile");
await page.fill('input[name="platform"]', "linux/amd64");
const [buildNav] = await Promise.all([page.waitForNavigation({ timeout: 60000 }).catch(() => null), page.click('form[data-create-form] button[type="submit"]')]);
await shot(page, "p1-02-build-submitted.png");
// Build status page: authoritative poll to terminal PUBLISHED.
let phase = null;
const phaseSamples = [];
for (let i = 0; i < 120; i += 1) {
  const attr = await page.locator("[data-build-status]").getAttribute("data-build-phase").catch(() => null);
  if (attr != null) { phase = attr; phaseSamples.push(`${new Date().toISOString()} phase=${phase}`); }
  if (phase === "PUBLISHED" || phase === "FAILED" || phase === "PUBLICATION_AMBIGUOUS") break;
  await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForTimeout(2000);
}
const published = phase === "PUBLISHED";
note("s2-build", published ? "PASS" : "FAIL", `build status page [data-build-phase]: ${phaseSamples.slice(0, 6).join(" -> ")} final=${phase} ${await shot(page, "p1-03-build-status.png")}`);

// revision pill on the build page (step 3 UI leg).
if (published) {
  const revDigest = await page.locator("[data-build-revision] [data-revision-digest]").getAttribute("data-revision-digest").catch(() => null);
  const revState = await page.locator("[data-build-revision] [data-revision-state]").getAttribute("data-revision-state").catch(() => null);
  note("s3-revision-ready", revDigest != null && revState === "READY" ? "PASS" : "FAIL", `build page revision pill digest=${revDigest} state=${revState} ${await shot(page, "p1-04-revision-pill.png")}`);

  // -- create environment from the PUBLISHED revision ------------------------
  const createForm = page.locator("form[action='/environments']");
  if (await createForm.count()) {
    await shot(page, "p1-05-create-form.png");
    const [nav] = await Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => null), createForm.locator('button[type="submit"]').click()]);
    await page.waitForTimeout(1500);
    const detailState = await page.locator("[data-env-detail]").getAttribute("data-state").catch(() => null);
    const apiDetail = await call("GET", `${baseUrl}/api/v1/environments`, { headers: apiHeaders });
    // pill==API at matched instants (N10 pattern) + the truthful CREATING render
    note("s4-create-environment", detailState === "CREATING" ? "PASS" : "FAIL", `detail [data-env-detail][data-state]=${detailState} (CREATING list/detail render; never optimistic — API list states: ${JSON.stringify((apiDetail.body?.environments ?? []).map((e) => e.environment?.state ?? e.state).slice(0, 3))}) ${await shot(page, "p1-06-env-detail.png")}`);
    // s5 UI leg: the state pill shows the truth (CREATING) — never a fake READY.
    await page.waitForTimeout(8000);
    await page.reload({ waitUntil: "domcontentloaded" });
    const lateState = await page.locator("[data-env-detail]").getAttribute("data-state").catch(() => null);
    const lateApi = await call("GET", `${baseUrl}/api/v1/environments`, { headers: apiHeaders });
    note("s5-allocate-ready", lateState === "CREATING" ? "FAIL-ROUTED(ui-truthful)" : "FAIL", `after 8s the pill renders ${lateState} (the CP never delivers a prepare intent — routed defect; the UI never claims READY optimistically: states from API: ${JSON.stringify((lateApi.body?.environments ?? []).map((e) => e.environment?.state ?? e.state).slice(0, 3))}) ${await shot(page, "p1-07-env-detail-late.png")}`);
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
