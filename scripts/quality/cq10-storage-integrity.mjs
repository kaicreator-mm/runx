/**
 * CQ10 v0.6.1 Admin /storage final-product observation oracle.
 * Separate from frozen CQ00 aggregate baseline. Never emit raw HTML, paths,
 * tenant/user details, secrets, cookies or request headers.
 */
const HEADING = "<h1>存储（管理员范围内的本地检查）</h1>";
const LABELS = ["总占用", "任务目录", "产物文件", "日志文件"];
const LABEL_SET = new Set(LABELS);
const STATES = [
  {marker: "检查状态：完整。", state: "complete"},
  {marker: "检查状态：不完整（截断）。", state: "truncated"},
  {marker: "检查状态：不可用（未知）。", state: "unavailable"},
];
const VALUE = /^(?:[0-9][0-9,.]*|[0-9][0-9,.]* (?:MB|GB))$/;
// No arbitrary text in return payloads. This is an observation classifier,
// NOT a product authorization or filesystem-integrity proof.
export function classifyV061StorageHtml(html) {
  if (typeof html !== "string" || html.length > 262144)
    return {valid:false,reason:"STORAGE_BODY_INVALID"};
  if (!html.includes(HEADING) || html.split(HEADING).length !== 2)
    return {valid:false,reason:"STORAGE_ROUTE_IDENTITY_MISSING"};
  const found = STATES.filter(x => html.includes(x.marker));
  if (found.length !== 1) return {valid:false,reason:"STORAGE_STATE_AMBIGUOUS"};
  const state = found[0].state;
  const cards = Object.create(null);
  const matches = html.matchAll(/<div class="card"><div class="num">([^<]{1,80})<\/div><div class="lbl">([^<]{1,80})<\/div><\/div>/g);
  for (const match of matches) {
    const val=match[1].trim(), label=match[2];
    if (!LABEL_SET.has(label)) continue;
    if (!VALUE.test(val) || Object.hasOwn(cards,label))
      return {valid:false,reason:"STORAGE_CARDS_INVALID"};
    cards[label]=val;
  }
  if (state === "complete") {
    if (!LABELS.every(label => Object.hasOwn(cards,label)))
      return {valid:false,reason:"STORAGE_COMPLETE_CARDS_MISSING"};
    return {valid:true,state,cards:Object.fromEntries(LABELS.map(x=>[x,cards[x]])),
      totals_trust:"PRODUCT_REPORTED_COMPLETE_NOT_INDEPENDENTLY_VERIFIED"};
  }
  if (Object.keys(cards).length !== 0)
    return {valid:false,reason:"STORAGE_PARTIAL_WITH_AGGREGATES"};
  if (!html.includes("未获得可信总量：") || !html.includes("请勿将未知解读为零"))
    return {valid:false,reason:"STORAGE_PARTIAL_WARNING_MISSING"};
  return {valid:true,state,cards:null,totals_trust:"UNKNOWN_DO_NOT_INFER_ZERO"};
}
export function classifyV061StorageObservation(observation) {
  if (!observation || typeof observation !== "object")
    return {valid:false,reason:"STORAGE_OBSERVATION_MISSING"};
  if (observation.kind !== "response" || observation.status !== 200)
    return {valid:false,reason:"STORAGE_STATUS_INVALID"};
  if (observation.body_truncated !== false)
    return {valid:false,reason:"STORAGE_BODY_TRUNCATED_OR_UNKNOWN"};
  if (observation.auth_role !== "admin")
    return {valid:false,reason:"STORAGE_ADMIN_ROLE_NOT_PROVEN"};
  return classifyV061StorageHtml(observation.body);
}
