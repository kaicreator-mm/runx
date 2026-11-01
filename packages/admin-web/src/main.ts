import { api, ApiFailure } from "./api.js";
import type { Bootstrap, Summary, JobFeed, CapabilityFeed } from "./api.js";
import { renderUiForm } from "./form.js";

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw Error("Admin-Web root not found");
let session: Bootstrap | null = null;
type Route = "/" | "/jobs" | "/capabilities";
const ROUTES: Readonly<Record<Route,string>> = {
  "/": "总览", "/jobs": "任务", "/capabilities": "Cell / MCP / Agent 能力",
};
function node<K extends keyof HTMLElementTagNameMap>(tag: K,text?:string,className?:string): HTMLElementTagNameMap[K] {
  const el=document.createElement(tag);
  if (text!==undefined) el.textContent=text; // never interpolate server data into HTML
  if (className) el.className=className;
  return el;
}
function displayError(target:HTMLElement,message:string):void {
  target.replaceChildren(node("p",message,"error"));
}
async function requireData<T>(target:HTMLElement,request:()=>Promise<T>,render:(value:T)=>void):Promise<void> {
  target.replaceChildren(node("p","正在读取权威状态…","muted"));
  try { render(await request()); }
  catch(e) { displayError(target,e instanceof ApiFailure
    ? `无法读取状态（${e.code}）。不能将未知当作零或成功。`
    : "与管理 API 的连接不可用；请检查部署与网络。"); }
}
function metric(label:string,value:string):HTMLElement {
  const c=node("div",undefined,"card");
  c.append(node("span",label,"muted"),node("p",value,"metric"));
  return c;
}
function loginView(message=""):void {
  session=null;
  const box=node("section",undefined,"panel login");
  box.append(node("h1","登录 runx 管理控制台"));
  box.append(node("p","使用已有 Admin 账户登录；凭据只发送到同源 JSON API。","muted"));
  const feedback=node("p",message,message?"error":"muted");
  box.append(feedback);
  box.append(renderUiForm({id:"admin_login",title:"登录",fields:[
    {name:"username",label:"用户名",kind:"text",required:true},
    {name:"password",label:"密码",kind:"password",required:true}
  ]},"登录",async values=>{
    try { await api.login(values.username??"",values.password??""); await boot(); }
    catch{ feedback.className="error"; feedback.textContent="登录失败：凭据无效、请求受限或服务不可用。"; }
  }));
  root!.replaceChildren(box);
}
function shell(context:Bootstrap):HTMLElement {
  const layout=node("div",undefined,"shell");
  const top=node("header",undefined,"top");
  const brand=node("div",undefined,"brand");brand.append(node("span","runx"),node("span"," 管理控制台"));
  const identity=node("div",`${context.principal.username} · ${context.principal.role}`,"muted");
  const logout=node("button","退出");logout.className="secondary";
  logout.addEventListener("click",()=>{
    if(!session?.csrfToken)return;
    void api.logout(session.csrfToken).then(()=>loginView()).catch(()=>loginView("注销请求失败，请检查网络和会话状态。"));
  });
  top.append(brand,identity,logout);
  const side=node("aside",undefined,"side");
  const nav=node("nav");nav.setAttribute("aria-label","管理导航");
  for(const [route,label] of Object.entries(ROUTES)) {
    if(route==="/capabilities"&&!context.capabilities.v06Projection)continue;
    const b=node("button",label);b.type="button";
    b.setAttribute("data-route",route);
    b.addEventListener("click",()=>{ window.history.pushState(null,"",route);void renderRoute(); });
    nav.append(b);
  }
  for(const label of ["环境","资源配置","集成设置","用户与审计"]) {
    const disabled=node("span",`${label} · API 迁移中`,"disabled");
    disabled.setAttribute("aria-disabled","true");nav.append(disabled);
  }
  side.append(nav);
  const main=node("main");main.id="main";main.tabIndex=-1;
  layout.append(top,side,main);
  return layout;
}
function renderTable(columns:readonly string[],rows:readonly (readonly string[])[]):HTMLElement {
  const wrap=node("div",undefined,"table-wrap"),table=node("table");
  const thead=node("thead"),header=node("tr");
  for(const title of columns)header.append(node("th",title));
  thead.append(header);
  const tbody=node("tbody");
  for(const values of rows) {
    const row=node("tr");
    for(const value of values)row.append(node("td",value));
    tbody.append(row);
  }
  if(!rows.length) {
    const row=node("tr"),cell=node("td","没有返回记录");cell.colSpan=columns.length;row.append(cell);tbody.append(row);
  }
  table.append(thead,tbody);wrap.append(table);return wrap;
}
async function overview(main:HTMLElement):Promise<void> {
  main.append(node("h1","运行概览"));
  const panel=node("section");main.append(panel);
  await requireData<Summary>(panel,api.summary,result=>{
    if(!Number.isSafeInteger(result.jobs_total)||result.jobs_total<0||!result.by_state||!result.at)throw Error("invalid_summary");
    const cards=node("div",undefined,"cards");
    cards.append(metric("任务总数",String(result.jobs_total)));
    for(const [state,count] of Object.entries(result.by_state))cards.append(metric(state,String(count)));
    cards.append(metric("数据时间",result.at));
    panel.replaceChildren(cards);
  });
}
async function jobs(main:HTMLElement):Promise<void> {
  main.append(node("h1","任务列表"));
  const select=node("select");select.setAttribute("aria-label","按任务状态筛选");
  select.append(new Option("全部状态",""));
  for(const s of ["Queued","Placing","Acquiring","Preparing","Running","Collecting","Completed","Failed","Interrupted","Cancelled"])select.add(new Option(s,s));
  const content=node("section");
  const controls=node("div",undefined,"panel");controls.append(node("label","状态筛选 "),select);
  main.append(controls,content);
  const draw=async()=>requireData<JobFeed>(content,()=>api.jobs(select.value),data=>{
    if(!Array.isArray(data.jobs))throw Error("invalid_jobs");
    content.replaceChildren(node("p",`观测时间：${data.observedAt}`,"muted"),
      renderTable(["任务 ID","状态","创建时间"],data.jobs.map(j=>[j.id,j.state,j.createdAt??"未知"])));
  });
  select.addEventListener("change",()=>{void draw();});await draw();
}
async function capabilities(main:HTMLElement):Promise<void> {
  main.append(node("h1","Cell / MCP / Agent 能力"));
  const panel=node("section");main.append(panel);
  await requireData<CapabilityFeed>(panel,api.capabilities,data=>{
    if(!Array.isArray(data.capabilities)||!data.effective_tenant)throw Error("invalid_projection");
    const cards=node("div",undefined,"cards");
    const good=data.capabilities.filter(c=>c.configured&&c.qualification==="QUALIFIED"&&c.health==="HEALTHY").length;
    cards.append(metric("收到能力记录",String(data.capabilities.length)),
      metric("已资格化且健康",String(good)),
      metric("未知 / 不能确认可用",String(data.capabilities.length-good)));
    const desc=node("p",`部署 ${data.deployment_id} · 租户 ${data.effective_tenant} · 公网暴露 ${data.public_exposure_enabled?"已配置":"禁用"}`,"muted");
    const rows=data.capabilities.map(c=>[c.label,c.configured?"已配置":"未配置",c.qualification,c.health,c.evidence_ref??"没有证据"]);
    panel.replaceChildren(desc,cards,node("p","缺少证据、UNKNOWN 或 UNAVAILABLE 不等于健康。","muted"),
      renderTable(["能力","配置","资格","健康","证据"],rows));
  });
}
async function renderRoute():Promise<void> {
  const context=session;
  if(!context){ loginView();return; }
  const route=window.location.pathname as Route;
  const safeRoute=(route in ROUTES && (route!=="/capabilities"||context.capabilities.v06Projection))
    ? route:"/";
  const layout=shell(context);
  root!.replaceChildren(layout);
  for(const btn of layout.querySelectorAll<HTMLButtonElement>("[data-route]"))
    if(btn.dataset.route===safeRoute)btn.setAttribute("aria-current","page");
  const main=layout.querySelector<HTMLElement>("#main")!;
  if(safeRoute==="/jobs")await jobs(main);
  else if(safeRoute==="/capabilities")await capabilities(main);
  else await overview(main);
}
async function boot():Promise<void> {
  try {
    const info=await api.bootstrap();
    if(!info.ok||!info.session||!info.csrfToken){loginView("需要交互式 Admin 会话才能访问控制台。");return;}
    session=info;await renderRoute();
  } catch(e) {
    if(e instanceof ApiFailure && e.status===401){loginView();return;}
    loginView("管理 API 暂不可用，无法确认当前会话。");
  }
}
window.addEventListener("popstate",()=>{void renderRoute();});
void boot();
