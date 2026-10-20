/**
 * CQ00 only-safe-to-publish interpretation of the REAL Admin read-only views.
 * Never retain or emit authentication cookies, HTML, tenant/user IDs or raw
 * report content. No product authority: this classifies fixture integrity.
 */
export function summarizeStorageHtml(body) {
  if (typeof body !== "string" || !body.includes("<h1>存储（产物与日志）</h1>")) {
    return { valid: false, reason: "STORAGE_ROUTE_IDENTITY_MISSING" };
  }
  // Current product pages.ts card() template — exact markup, bounded numbers
  // and whitelisted labels. Do not export arbitrary DOM text.
  const allowed = new Set(["总占用", "任务目录", "产物文件", "日志文件"]);
  const cards = {};
  const regex = /<div class="card"><div class="num">([^<]{1,80})<\/div><div class="lbl">([^<]{1,80})<\/div><\/div>/g;
  for (const match of body.matchAll(regex)) {
    const label = match[2];
    const value = match[1].trim();
    if (allowed.has(label) && /^(?:[0-9][0-9,.]*|[0-9][0-9,.]* (?:MB|GB)|—)$/.test(value))
      cards[label] = value;
  }
  if (![...allowed].every(label => Object.hasOwn(cards, label))) {
    return { valid: false, reason: "STORAGE_AGGREGATE_CARDS_MISSING" };
  }
  return {
    valid: true,
    cards,
    root_missing: body.includes("目录不存在——控制面尚未产生数据"),
    // An aggregate from the current product can conceal partial/EACCES reads:
    // this is observable baseline, never a CQ07 qualification.
    interpretation: "UNFIXED_STORAGE_AGGREGATE_OBSERVATION",
  };
}
export function classifyMeResponse(input) {
  if (input.kind !== "response" || input.status !== 200 || input.body_truncated) {
    return { valid: false, reason: "ME_STATUS_OR_BODY_INVALID" };
  }
  // No username, tenant or raw JSON is retained in the returned summary.
  return { valid: input.me_identity_valid === true,
    reason: input.me_identity_valid === true ? null : "ME_IDENTITY_MISSING" };
}
export function validateProbeObservations(data) {
  if (!data || data.schema !== "runx/cq00/admin-read-only-observation-v1")
    return { valid: false, reason: "PROBE_SCHEMA_INVALID" };
  const before=data.before?.raw ?? [];
  const after=data.after?.raw ?? [];
  if (before.length === 0 || after.length === 0 ||
      ![...before,...after].every(x => classifyMeResponse(x).valid))
    return { valid: false, reason: "AUTH_CONTROL_INVALID" };
  const during = data.during?.raw ?? [];
  if (during.length === 0 ||
      during.some(x => x.kind === "response" && !classifyMeResponse(x).valid))
    return { valid: false, reason: "DURING_AUTH_OR_ROUTE_INVALID" };
  const storage = data.storage;
  if (!storage) return { valid:false, reason:"STORAGE_OBSERVATION_MISSING" };
  if (storage.kind === "response") {
    if (storage.status !== 200 || storage.body_truncated ||
      storage.storage_aggregate?.valid !== true || storage.storage_aggregate.root_missing)
      return { valid: false, reason: "STORAGE_STATUS_OR_AGGREGATE_INVALID" };
    return { valid: true, status: "OBSERVED_UNFIXED_BASELINE" };
  }
  if (storage.kind === "error" && storage.external_timeout === true)
    return { valid: true, status: "BASELINE_EXPECTED_KNOWN_FAIL_TIMEOUT_NO_AGGREGATE" };
  return { valid: false, reason: "STORAGE_TRANSPORT_OR_DRIVER_INVALID" };
}
