// INT001 harness — INT001-N7/N8/N10 browser legs (playwright headless
// chromium, Windows loopback stack, direct 127.0.0.1 admin URL).
//   N7  viewer: mutation affordances omitted at render time AND direct POSTs
//       refused 403 (both through the browser session).
//   N8  tenant-B operator: guessed tenant-A URLs render 404 (never data).
//   N10 UI truth: the rendered state pill equals the API state at matched
//       instants; the login/redirect truth.
import { readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "../lib/pw.mjs";
import { appendStep, call } from "../lib/api.mjs";

const baseUrl = process.env.INT001_BASE_URL;
const credsDir = process.env.INT001_CREDS;
const runDir = process.env.INT001_RUN;
const negEnvId = process.env.INT001_NEG_ENV_ID;
const passwords = JSON.parse(readFileSync(path.join(credsDir, "passwords.json"), "utf8"));
const shots = path.join(runDir, "screenshots");
mkdirSync(shots, { recursive: true });
const note = (j, step, verdict, detail) => appendStep(runDir, j, step, "ui", verdict, detail);
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(shots, name), fullPage: true });
  return `screenshots/${name}`;
};
const login = async (username, password) => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(`${baseUrl}/login`);
  await p.fill('input[name="username"]', username);
  await p.fill('input[name="password"]', password);
  await Promise.all([p.waitForNavigation(), p.click('button[type="submit"]')]);
  return { ctx, p };
};

const browser = await chromium.launch({ headless: true });

// -- N7 viewer legs ----------------------------------------------------------
{
  const { ctx, p } = await login("int001-viewer", passwords.viewerA);
  const newPageOk = await p.goto(`${baseUrl}/environments/new`).then(() => true).catch(() => false);
  const noMutationNew = await p.locator("[data-viewer-no-mutation]").count();
  note("N7", "viewer-new-page-no-mutation", newPageOk && noMutationNew === 1 ? "PASS" : "FAIL", `/environments/new as viewer renders [data-viewer-no-mutation] (count=${noMutationNew}, no create form: ${await p.locator("form[data-create-form]").count()}) ${await shot(p, "n7-01-viewer-new.png")}`);
  // direct POST from the browser (session cookie rides automatically)
  const postResult = await p.evaluate(async (url) => {
    const res = await fetch(`${url}/api/v1/environments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_version: "0.4.0-api001-r1", idempotency_key: `n7-ui-${Date.now()}`, revision_id: "any", workspace: { root: "/workspace" }, compute: { cpu: 1, memory_gib: 1, max_seconds: 60 }, network: {} }),
    });
    return { status: res.status };
  }, baseUrl);
  note("N7", "viewer-direct-post-403", postResult.status === 403 ? "PASS" : "FAIL", `direct POST /api/v1/environments from the viewer browser session -> ${postResult.status}`);
  // detail page: mutation controls omitted
  await p.goto(`${baseUrl}/environments/${negEnvId}`);
  const mutationControls = await p.locator("[data-mutation-controls]").count();
  note("N7", "viewer-detail-no-controls", mutationControls === 0 ? "PASS" : "FAIL", `environment detail as viewer renders NO [data-mutation-controls] (count=${mutationControls}) ${await shot(p, "n7-02-viewer-detail.png")}`);
  await ctx.close();
}

// -- N8 tenant-B guessed URLs (per-leg isolation: a leg failure records FAIL, never aborts the spec) --
{
  const { ctx, p } = await login("int001-opb", passwords.opB);
  await p.goto(`${baseUrl}/environments/${negEnvId}`);
  const bodyText = await p.locator("body").innerText();
  const sessionAlive = !p.url().includes("/login");
  const body404 = sessionAlive && (bodyText.includes("404") || bodyText.includes("不存在") || p.url().includes("404"));
  const statusViaApi = await p.evaluate(async ({ url, env }) => {
    const res = await fetch(`${url}/api/v1/environments/${env}`);
    return res.status;
  }, { url: baseUrl, env: negEnvId });
  note("N8", "guessed-url-404", body404 && statusViaApi === 404 ? "PASS" : "FAIL", `tenant-B navigating /environments/${negEnvId} renders the 404 page=${body404}; same-session API GET -> ${statusViaApi} ${await shot(p, "n8-01-guessed-env.png")}`);
  await p.goto(`${baseUrl}/environments`);
  const listSessionAlive = !p.url().includes("/login");
  const listText = await p.locator("body").innerText();
  note("N8", "tenant-b-list-empty", listSessionAlive && !listText.includes(negEnvId) ? "PASS" : "FAIL", `tenant-B environment list does NOT contain tenant-A's env id ${await shot(p, "n8-02-tenant-b-list.png")}`);
  await ctx.close();
}

// -- N10 UI truth: pill == API at matched instants ---------------------------
{
  const { ctx, p } = await login("int001-op", passwords.opA);
  await p.goto(`${baseUrl}/environments`);
  const rowState = await p.locator(`tr[data-env-id="${negEnvId}"]`).getAttribute("data-state").catch(() => null);
  const apiEnv = await call("GET", `${baseUrl}/api/v1/environments/${negEnvId}`, { headers: { cookie: JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8")).cookie } });
  const apiState = apiEnv.body?.environment?.environment?.state ?? null;
  note("N10", "list-pill-equals-api", rowState === apiState ? "PASS" : "FAIL", `list row [data-state]=${rowState} vs API state=${apiState} at matched instant ${await shot(p, "n10-01-list-pill.png")}`);
  await p.goto(`${baseUrl}/environments/${negEnvId}`);
  const detailState = await p.locator("[data-env-detail]").getAttribute("data-state").catch(() => null);
  const detailApi = await call("GET", `${baseUrl}/api/v1/environments/${negEnvId}`, { headers: { cookie: JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8")).cookie } });
  note("N10", "detail-pill-equals-api", detailState === detailApi.body?.environment?.environment?.state ? "PASS" : "FAIL", `detail [data-state]=${detailState} vs API state=${detailApi.body?.environment?.environment?.state} ${await shot(p, "n10-02-detail-pill.png")}`);
  // unauthenticated navigation redirects to /login (never a data render)
  const anon = await browser.newContext();
  const anonPage = await anon.newPage();
  await anonPage.goto(`${baseUrl}/environments`);
  note("N10", "anon-redirect", anonPage.url().includes("/login") ? "PASS" : "FAIL", `anonymous /environments -> ${anonPage.url()} ${await shot(anonPage, "n10-03-anon-redirect.png")}`);
  await anon.close();
  await ctx.close();
}

await browser.close();
console.log(JSON.stringify({ role: "negatives-ui", url: baseUrl, finishedAt: new Date().toISOString() }));
