import { api, ApiFailure } from "./api.js";
import type { Bootstrap, Summary, JobFeed, CapabilityFeed, SettingsFeed, AuditFeed, TokenFeed, WoodpeckerStatus, ImagesFeed, CiConnectionFeed, SshKeyFeed, JobDetailFeed, JobLogsFeed, PoolFeed, UsersFeed, IdentityForms } from "./api.js";
import type { IdentityScreenHost } from "./screens/identity/types.js";
import { ResourceLeasesScreen, ResourceNodesScreen, ResourceTopologyScreen } from "./screens/resources/screens.js";
import { renderEnvironmentsScreen, renderEnvironmentDetail } from "./screens/environments/mod.js";
import type { ScreenSession as EnvironmentScreenSession } from "./screens/environments/mod.js";
import { renderMcpScreen } from "./screens/integrations/mcp.js";
import { renderReportsScreen } from "./screens/integrations/reports.js";
import { renderVerificationScreen } from "./screens/integrations/verification.js";
import { renderCreateUserForm } from "./screens/identity/create-user.js";
import { renderUiForm } from "./form.js";
import { projectAdminSearch, validSearchQuery } from "./search.js";

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw Error("Admin-Web root not found");
let session: Bootstrap | null = null;
type Route = "/" | "/jobs" | "/capabilities" | "/settings" | "/audit" | "/resources" | "/users" | "/environments" | "/executions" | "/tokens" | "/integrations" | "/images" | "/ssh-keys" | "/pool" | "/search" | "/account";
type NavItem = { href:string; label:string; icon:string; route:Route };
type NavSection = { title:string; items:readonly NavItem[] };
const ROUTES: Readonly<Record<Route,string>> = {
  "/":"运行概览","/jobs":"任务列表","/capabilities":"能力状态",
  "/settings":"默认配置","/audit":"审计日志","/resources":"资源租约",
  "/users":"用户与权限","/environments":"环境实例","/executions":"执行历史",
  "/tokens":"API 令牌","/integrations":"Woodpecker","/images":"基础镜像",
  "/ssh-keys":"SSH 公钥","/pool":"固定资源池","/search":"搜索","/account":"我的账号",
};
const NAV_SECTIONS: readonly NavSection[] = [
  {title:"工作台",items:[{href:"/",label:"运行概览",icon:"▦",route:"/"}]},
  {title:"负载",items:[
    {href:"/jobs",label:"任务列表",icon:"☷",route:"/jobs"},
    {href:"/search",label:"搜索",icon:"⌕",route:"/search"}]},
  {title:"资源",items:[
    {href:"/resources",label:"资源租约",icon:"▤",route:"/resources"},
    {href:"/pool",label:"固定资源池",icon:"▥",route:"/pool"},
    {href:"/images",label:"基础镜像",icon:"◫",route:"/images"},
    {href:"/ssh-keys",label:"SSH 公钥",icon:"⚿",route:"/ssh-keys"},
    {href:"/resources?view=topology",label:"拓扑摘要",icon:"◇",route:"/resources"}]},
  {title:"环境",items:[
    {href:"/environments",label:"环境实例",icon:"▣",route:"/environments"},
    {href:"/environments?view=build",label:"构建运行时",icon:"⬡",route:"/environments"},
    {href:"/executions",label:"执行历史",icon:"◷",route:"/executions"}]},
  {title:"集成",items:[
    {href:"/integrations",label:"Woodpecker",icon:"⇄",route:"/integrations"},
    {href:"/integrations?view=mcp",label:"MCP 状态",icon:"◈",route:"/integrations"},
    {href:"/capabilities",label:"能力状态",icon:"◉",route:"/capabilities"},
    {href:"/integrations?view=reports",label:"诊断报告",icon:"▤",route:"/integrations"},
    {href:"/integrations?view=verification",label:"验证报告",icon:"✓",route:"/integrations"}]},
  {title:"设置",items:[
    {href:"/settings",label:"默认配置",icon:"⚙",route:"/settings"},
    {href:"/users",label:"用户与权限",icon:"♙",route:"/users"},
    {href:"/tokens",label:"API 令牌",icon:"⚿",route:"/tokens"},
    {href:"/audit",label:"审计日志",icon:"▤",route:"/audit"},
    {href:"/account",label:"我的账号",icon:"◉",route:"/account"}]},
];
function navVisible(item:NavItem,context:Bootstrap):boolean {
  return !((item.route==="/capabilities"&&!context.capabilities.v06Projection)||
    (item.route==="/audit"&&context.principal.role!=="admin")||
    (item.route==="/users"&&context.principal.role!=="admin")||
    (item.route==="/tokens"&&context.principal.role==="viewer"));
}
function activeNavHref():string {
  const view=new URLSearchParams(window.location.search).get("view");
  return window.location.pathname+(view?"?view="+encodeURIComponent(view):"");
}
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
const JOB_STATE_LABELS:Readonly<Record<string,string>>={
  Queued:"排队中",Placing:"正在放置",Acquiring:"正在申请资源",
  Preparing:"准备中",Running:"运行中",Collecting:"收集中",
  Completed:"已完成",Failed:"失败",Interrupted:"已中断",Cancelled:"已取消",
};
function jobStateLabel(state:string):string {
  return JOB_STATE_LABELS[state]??("未知状态（"+state+"）");
}
const ROLE_LABELS:Readonly<Record<string,string>>={
  admin:"管理员",operator:"操作员",viewer:"只读用户",
};
function roleLabel(role:string):string { return ROLE_LABELS[role]??role; }
function loginView(message=""):void {
  session=null;
  const box=node("section",undefined,"panel login");
  box.append(node("h1","登录 Runx 管理控制台"));
  box.append(node("p","使用现有管理员账户登录，凭据只提交至同源管理接口。","muted"));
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
  const side=node("aside",undefined,"side");
  side.id="admin-sidebar";
  const brand=node("div",undefined,"brand");
  brand.append(node("span","⬡","brand-symbol"));
  const brandCopy=node("div",undefined,"brand-copy");
  brandCopy.append(node("strong","runx"),node("small","资源与执行平台"));
  brand.append(brandCopy);
  side.append(brand);
  const workspace=node("div",undefined,"workspace");
  workspace.append(node("small","当前工作空间"),
    node("strong",context.principal.tenant),
    node("span","登录角色："+roleLabel(context.principal.role),"workspace-role"));
  side.append(workspace);
  const nav=node("nav");
  nav.id="admin-nav";
  nav.setAttribute("aria-label","管理导航");
  const active=activeNavHref();
  for(const section of NAV_SECTIONS){
    const visible=section.items.filter(item=>navVisible(item,context));
    if(!visible.length)continue;
    const group=node("div",undefined,"nav-group");
    group.append(node("div",section.title,"nav-group-label"));
    for(const item of visible){
      const b=node("button",undefined,"nav-item");
      b.type="button";
      b.setAttribute("data-route",item.href);
      b.append(node("span",item.icon,"nav-icon"),node("span",item.label,"nav-text"));
      if(item.href===active||
        (item.href===window.location.pathname&&!new URLSearchParams(window.location.search).has("view")))
        b.setAttribute("aria-current","page");
      b.addEventListener("click",()=>{
        window.history.pushState(null,"",item.href);
        side.classList.remove("is-open");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      group.append(b);
    }
    nav.append(group);
  }
  side.append(nav,node("p","v0.6.3 · 所有状态以服务端为准","side-footnote"));
  const top=node("header",undefined,"top");
  const topLeft=node("div",undefined,"top-left");
  const menuToggle=node("button","☰","mobile-nav-toggle secondary");
  menuToggle.type="button";
  menuToggle.setAttribute("aria-label","展开或收起导航");
  menuToggle.setAttribute("aria-controls","admin-sidebar");
  menuToggle.setAttribute("aria-expanded","false");
  menuToggle.addEventListener("click",()=>{
    const expanded=side.classList.toggle("is-open");
    menuToggle.setAttribute("aria-expanded",String(expanded));
  });
  const trail=node("div",undefined,"breadcrumb");
  trail.append(node("span","Runx 管理控制台"),node("span","›","breadcrumb-separator"));
  const current=NAV_SECTIONS.flatMap(group=>group.items).find(item=>item.href===active);
  trail.append(node("strong",current?.label??ROUTES[window.location.pathname as Route]??"运行概览"));
  topLeft.append(menuToggle,trail);
  const topRight=node("div",undefined,"top-right");
  const searchForm=node("form",undefined,"global-search");
  searchForm.setAttribute("role","search");
  const searchLabel=node("label","搜索任务与租约");
  searchLabel.htmlFor="global-search-input";
  const searchInput=node("input");
  searchInput.id=searchLabel.htmlFor;
  searchInput.type="search";searchInput.name="q";searchInput.maxLength=64;
  searchInput.placeholder="搜索任务 ID / 租约 ID";
  searchInput.autocomplete="off";
  searchInput.value=window.location.pathname==="/search"?
    (new URLSearchParams(window.location.search).get("q")??""):"";
  const searchButton=node("button","搜索","search-submit");
  searchButton.type="submit";
  searchForm.append(searchLabel,searchInput,searchButton);
  searchForm.addEventListener("submit",event=>{
    event.preventDefault();
    window.history.pushState(null,"","/search?q="+encodeURIComponent(searchInput.value.trim()));
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  const identity=node("div",undefined,"identity");
  identity.append(node("span",context.principal.username.slice(0,2).toUpperCase(),"avatar"));
  const identityText=node("div",undefined,"identity-copy");
  identityText.append(node("strong",context.principal.username),node("small",roleLabel(context.principal.role)));
  identity.append(identityText);
  const logout=node("button","退出","secondary logout-button");
  logout.addEventListener("click",()=>{
    if(!session?.csrfToken)return;
    void api.logout(session.csrfToken).then(()=>loginView()).catch(()=>
      loginView("注销请求失败，请检查网络和会话状态。"));
  });
  topRight.append(searchForm,identity,logout);
  top.append(topLeft,topRight);
  const main=node("main");
  main.id="main";main.tabIndex=-1;
  layout.append(side,top,main);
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
    for(const [index,value] of values.entries()){
      const cell=node("td");
      if(columns[index]==="状态"){
        const chip=node("span",value,"status-pill");
        const tone=/已完成|有效|已启用|健康|成功/.test(value)?"success":
          /失败|错误|已禁用|已吊销/.test(value)?"failure":
          /运行中|准备中|正在|排队中/.test(value)?"running":"unknown";
        chip.classList.add("status-pill-"+tone);
        cell.append(chip);
      }else cell.textContent=value;
      row.append(cell);
    }
    tbody.append(row);
  }
  if(!rows.length) {
    const row=node("tr"),cell=node("td","没有返回记录");cell.colSpan=columns.length;row.append(cell);tbody.append(row);
  }
  table.append(thead,tbody);wrap.append(table);return wrap;
}
async function searchPage(main:HTMLElement):Promise<void> {
  main.append(node("h1","搜索任务与租约"));
  main.append(node("p","仅检索当前登录租户的任务和租约 JSON 列表；不是跨租户全局索引。","muted"));
  const query=new URLSearchParams(window.location.search);
  const raw=query.get("q");
  const panel=node("section",undefined,"panel");main.append(panel);
  if(raw===null||query.size!==1){
    panel.append(node("p","在顶部输入任务 ID、状态、租约 ID、厂商或区域。","muted"));
    return;
  }
  let term:string;
  try {term=validSearchQuery(raw);}
  catch {displayError(panel,"搜索词为空、过长或包含控制字符。");return;}
  await requireData(panel,async()=>{
    const [jobs,leases]=await Promise.all([api.jobs(),api.leases()]);
    return projectAdminSearch(term,jobs,leases);
  },results=>{
    panel.replaceChildren(node("p",`搜索词：${term}`,"muted"),
      node("p",`任务观测于 ${results.jobsObservedAt}；租约观测于 ${results.leasesObservedAt}`,"muted"),
      node("h2",`任务（${results.jobs.length}）`),
      renderTable(["任务 ID","状态","创建时间"],results.jobs.map(j=>[j.id,j.state,j.createdAt??"未知"])),
      node("h2",`租约（${results.leases.length}）`),
      renderTable(["租约 ID","状态","云厂商","资源类型","区域"],results.leases.map(l=>[
        l.id,l.state,l.provider,l.resourceClass,l.region??"未知",
      ])));
  });
}
async function overview(main:HTMLElement):Promise<void> {
  const heading=node("div",undefined,"page-heading");
  const title=node("div");
  title.append(node("div","运行状态 / 总览","eyebrow"),
    node("h1","运行概览"),
    node("p","当前租户的权威任务摘要、状态分布与常用入口。","muted"));
  heading.append(title);
  const viewJobs=node("button","查看任务列表","secondary");
  viewJobs.addEventListener("click",()=>{
    window.history.pushState(null,"","/jobs");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  heading.append(viewJobs);
  main.append(heading);
  const panel=node("section",undefined,"dashboard");
  main.append(panel);
  await requireData<Summary>(panel,api.summary,result=>{
    if(!Number.isSafeInteger(result.jobs_total)||result.jobs_total<0||
      !result.by_state||!result.at||
      Object.values(result.by_state).some(n=>!Number.isSafeInteger(n)||n<0))
      throw Error("invalid_summary");
    const summaryCards=node("div",undefined,"dashboard-cards");
    const summaries:readonly (readonly [string,string,string,string])[]=[
      ["任务总数",String(result.jobs_total),"all","☷"],
      ["已完成",result.by_state.Completed===undefined?"未知":String(result.by_state.Completed),"success","✓"],
      ["运行中",result.by_state.Running===undefined?"未知":String(result.by_state.Running),"running","◷"],
      ["失败",result.by_state.Failed===undefined?"未知":String(result.by_state.Failed),"failure","!"],
    ];
    for(const [label,value,tone,icon] of summaries){
      const card=metric(label,value);
      card.classList.add("dashboard-card","dashboard-"+tone);
      const symbol=node("span",icon,"metric-icon");
      symbol.setAttribute("aria-hidden","true");
      card.append(symbol);
      summaryCards.append(card);
    }
    const grids=node("div",undefined,"dashboard-grid");
    const distribution=node("section",undefined,"panel distribution-panel");
    distribution.append(node("h2","任务状态分布"),
      node("p","仅根据服务端状态计数展示，不估算趋势。","muted"));
    const bar=node("div",undefined,"state-distribution");
    bar.setAttribute("aria-label","任务状态占比分布");
    const parts=Object.entries(result.by_state);
    const total=parts.reduce((sum,[,count])=>sum+count,0);
    const legend=node("div",undefined,"state-legend");
    for(const [state,count] of parts){
      const kind=state==="Completed"?"success":state==="Failed"?"failure":
        state==="Running"?"running":"other";
      if(total>0&&count>0){
        const segment=node("span",undefined,"state-segment state-"+kind);
        segment.style.width=String(100*count/total)+"%";
        segment.title=state+"："+count;
        bar.append(segment);
      }
      const entry=node("span",undefined,"legend-entry");
      entry.append(node("i",undefined,"legend-dot state-"+kind),node("span",jobStateLabel(state)+"："+count));
      legend.append(entry);
    }
    if(!parts.length)legend.append(node("span","服务端未返回状态条目","muted"));
    distribution.append(bar,legend,node("p","观测时间："+result.at,"observed-at"));
    const shortcuts=node("section",undefined,"panel shortcuts");
    shortcuts.append(node("h2","常用入口"),
      node("p","前往已实现的业务页面。","muted"));
    const entries:readonly (readonly [string,string,string])[]=[
      ["/jobs","任务与日志","查看状态、结果及取消资格"],
      ["/environments","环境实例","创建、执行、保存、释放和恢复"],
      ["/resources","资源租约","租约及有权限的安全操作"],
      ["/integrations","Woodpecker","连接状态与扩缩容控制"],
    ];
    for(const [href,label,description] of entries){
      const button=node("button",undefined,"shortcut");
      button.type="button";
      button.append(node("strong",label),node("small",description),node("span","›","shortcut-arrow"));
      button.addEventListener("click",()=>{
        window.history.pushState(null,"",href);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      shortcuts.append(button);
    }
    grids.append(distribution,shortcuts);
    panel.replaceChildren(summaryCards,grids);
  });
  const recent=node("section",undefined,"panel dashboard-recent");
  recent.append(node("h2","任务记录"));main.append(recent);
  await requireData<JobFeed>(recent,()=>api.jobs(),feed=>{
    if(!Array.isArray(feed.jobs)||!feed.observedAt)throw Error("invalid_jobs");
    const display=feed.jobs.slice(0,6);
    const table=renderTable(["任务 ID","状态","创建时间","操作"],
      display.map(job=>[job.id,jobStateLabel(job.state),job.createdAt??"未知",""]));
    const rows=table.querySelectorAll<HTMLTableRowElement>("tbody tr");
    for(const [i,job] of display.entries()){
      const cell=rows[i]?.lastElementChild;
      if(!cell)continue;
      const button=node("button","查看详情","secondary");
      button.addEventListener("click",()=>{
        window.history.pushState(null,"","/jobs?id="+encodeURIComponent(job.id));
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      cell.append(button);
    }
    recent.replaceChildren(node("h2","任务记录"),node("p","按服务端返回顺序显示 · 观测于 "+feed.observedAt,"muted"),table);
  });
}
async function jobs(main:HTMLElement):Promise<void> {
  main.append(node("h1","任务列表"));
  const select=node("select");select.setAttribute("aria-label","按任务状态筛选");
  select.append(new Option("全部状态",""));
  for(const s of ["Queued","Placing","Acquiring","Preparing","Running","Collecting","Completed","Failed","Interrupted","Cancelled"])select.add(new Option(jobStateLabel(s),s));
  const content=node("section");
  const controls=node("div",undefined,"panel");controls.append(node("label","状态筛选 "),select);
  main.append(controls,content);
  const draw=async()=>requireData<JobFeed>(content,()=>api.jobs(select.value),data=>{
    if(!Array.isArray(data.jobs))throw Error("invalid_jobs");
    const table=renderTable(["任务 ID","状态","创建时间","操作"],
      data.jobs.map(j=>[j.id,jobStateLabel(j.state),j.createdAt??"未知",""]));
    const rows=table.querySelectorAll<HTMLTableRowElement>("tbody tr");
    for(const [i,job] of data.jobs.entries()){
      const cell=rows[i]?.lastElementChild;
      if(!cell)continue;
      const view=node("button","查看详情");view.className="secondary";
      view.addEventListener("click",()=>{
        window.history.pushState(null,"","/jobs?id="+encodeURIComponent(job.id));
        void renderRoute();
      });
      cell.append(view);
    }
    content.replaceChildren(node("p",`观测时间：${data.observedAt}`,"muted"),table);
  });
  select.addEventListener("change",()=>{void draw();});await draw();
}
async function jobDetail(main:HTMLElement,id:string):Promise<void> {
  main.append(node("h1","任务详情"));
  const back=node("button","返回任务列表");back.className="secondary";
  back.addEventListener("click",()=>{
    window.history.pushState(null,"","/jobs");void renderRoute();
  });
  main.append(back);
  const detail=node("section",undefined,"panel");
  main.append(detail);
  let current:JobDetailFeed|null=null;
  await requireData<JobDetailFeed>(detail,()=>api.jobDetail(id),feed=>{
    if(!feed.ok||feed.job.id!==id||!feed.job.state)throw Error("invalid_job");
    current=feed;
    const j=feed.job;
    detail.replaceChildren(node("h2",j.id),
      metric("状态",jobStateLabel(j.state)),
      metric("尝试次数",j.attempt===null?"未知":String(j.attempt)),
      metric("创建时间",j.createdAt??"未知"),
      metric("最近更新",j.updatedAt??"未知"),
      metric("租约",j.leaseId??"未知"),
      node("p",`观测于 ${feed.observedAt}`,"muted"));
    if(j.result) {
      const result=node("section",undefined,"panel");
      result.append(node("h3","执行结果"),
        metric("结果状态",j.result.state??"未知"),
        metric("退出码",j.result.exitCode===null?"未知":String(j.result.exitCode)));
      if(j.result.message!==null)result.append(node("pre",j.result.message));
      detail.append(result);
    }
    if(feed.canCancel&&session?.principal.role!=="viewer"){
      const action=node("button","请求取消任务");action.className="secondary";
      const feedback=node("p");feedback.setAttribute("role","status");
      action.addEventListener("click",()=>{
        if(!window.confirm("确认向控制面发送取消任务请求？"))return;
        action.disabled=true;
        void api.cancelJob(id,session!.csrfToken!,j.state).then(async()=>{
          main.replaceChildren();
          await jobDetail(main,id);
          main.prepend(node("p","取消请求已受理；最终状态以重新读取的控制面结果为准。","muted"));
        }).catch(e=>{
          action.disabled=false;feedback.className="error";
          feedback.textContent=e instanceof ApiFailure?
            `取消未确认（${e.code}），请重新查询状态。`:
            "取消结果未知，请刷新当前任务，不要重复发送。";
        });
      });
      detail.append(action,feedback);
    }
  });
  if(current===null)return;
  const section=node("section",undefined,"panel");
  section.append(node("h2","运行日志"),node("p","按序号分页读取，每页最多 100 条；控制面不可用时不显示假日志。","muted"));
  const logs=node("div");section.append(logs);main.append(section);
  const load=async(cursor?:number):Promise<void>=>{
    await requireData<JobLogsFeed>(logs,()=>api.jobLogs(id,cursor),data=>{
      if(!data.ok||!Array.isArray(data.logs))throw Error("invalid_job_logs");
      const entries=node("div",undefined,"logs");
      for(const item of data.logs) {
        const line=node("p");
        line.append(node("span",`#${item.seq} ${item.stream} ${item.at??""} · `,"muted"),
          node("span",item.text));
        entries.append(line);
      }
      if(!data.logs.length)entries.append(node("p","本页暂无日志。","muted"));
      logs.replaceChildren(entries,node("p",`观测于 ${data.observedAt}`,"muted"));
      if(data.nextCursor!==null){
        const more=node("button","下一页");more.className="secondary";
        more.addEventListener("click",()=>{void load(data.nextCursor!);});
        logs.append(more);
      }
    });
  };
  await load();
}
async function capabilities(main:HTMLElement):Promise<void> {
  main.append(node("h1","能力状态"));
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
async function images(main:HTMLElement):Promise<void> {
  main.append(node("h1","基础镜像"));
  const panel=node("section");main.append(panel);
  await requireData<ImagesFeed>(panel,api.images,feed=>{
    if (!Array.isArray(feed.revisions)||!Array.isArray(feed.builds)||
      !Array.isArray(feed.providers)||!feed.schema?.revision)throw Error("invalid_images");
    const note=node("p",
      `租户：${feed.tenant} · 当前激活修订：${feed.activeRevisionId??"未设置"} · 观测时间：${feed.observedAt}`,"muted");
    const rows=feed.revisions.flatMap(rev=>rev.images.map(image=>[
      rev.revision_id,image.provider,image.region,image.image_id,rev.created_at,
    ]));
    panel.replaceChildren(note,renderTable(
      ["修订","云厂商","区域","镜像 ID","创建时间"],rows));
    const buildPanel=node("div",undefined,"panel");
    buildPanel.append(node("h2","镜像构建历史"),
      renderTable(["任务","云厂商","区域","名称","状态"],
        feed.builds.map(b=>[b.id,b.provider,b.region,b.name,b.state])));
    panel.append(buildPanel);
    if(session?.principal.role!=="admin"){
      panel.append(node("p","当前账户只有读取权限。","muted"));return;
    }
    if(!feed.providers.length){
      panel.append(node("p","当前未配置可用于镜像登记的云厂商。","error"));return;
    }
    const formPanel=node("div",undefined,"panel");
    formPanel.append(node("h2","登记已有镜像"),
      node("p","仅登记现有镜像，不在此操作中创建云资源。","muted"));
    const feedback=node("p");feedback.setAttribute("role","status");
    const form=renderUiForm({id:"image_register",title:"登记已有镜像",fields:feed.schema.fields},
      "登记镜像",async values=>{
        try {
          await api.registerImage({_csrf:session!.csrfToken!,revision:feed.schema.revision,
            provider:values.provider??"",region:values.region??"",image_id:values.image_id??""});
          main.replaceChildren();await images(main);
        }catch(e){
          feedback.className="error";
          feedback.textContent=e instanceof ApiFailure?
            `登记未确认（${e.code}），请重新读取权威修订列表。`:
            "登记结果未知；请重新读取镜像列表后再操作。";
        }
      });
    formPanel.append(form,feedback);panel.append(formPanel);
  });
}
async function pool(main:HTMLElement):Promise<void> {
  main.append(node("h1","固定资源池"));
  main.append(node("p","只展示部署有效租户的真实节点；登记节点不代表 Agent 已在线。","muted"));
  const section=node("section");main.append(section);
  await requireData<PoolFeed>(section,api.pool,feed=>{
    if(!feed.ok||!Array.isArray(feed.nodes)||!feed.schema?.revision)
      throw Error("invalid_pool");
    const rows=feed.nodes.map(n=>[
      n.id,n.status,
      String(n.cpuAllocated)+"/"+String(n.cpuTotal),
      String(n.memoryAllocatedGiB)+"/"+String(n.memoryGiB),
      n.arch??"未知",n.region??"未知",n.lastHeartbeat??"未知",
    ]);
    section.replaceChildren(node("p",`观测于 ${feed.observedAt}`,"muted"),
      renderTable(["节点","状态","CPU 已用/总","内存 GiB 已用/总","架构","区域","心跳"],rows));
    if(session?.principal.role==="viewer"){
      section.append(node("p","当前角色只有读取权限，不能登记节点。","muted"));return;
    }
    const feedback=node("p");feedback.setAttribute("role","status");
    const form=renderUiForm({id:"pool_register",title:"登记固定池节点",fields:feed.schema.fields},
      "登记节点",async values=>{
        try {
          await api.registerPoolNode({
            _csrf:session!.csrfToken!,revision:feed.schema.revision,
            nodeId:values.nodeId??"",cpu:values.cpu??"",
            memoryGiB:values.memoryGiB??"",arch:values.arch??"",
            region:values.region??"",
          });
          main.replaceChildren();
          await pool(main);
          main.prepend(node("p","节点登记已受理；只有 Agent 心跳证明在线。","muted"));
        }catch(e){
          feedback.className="error";
          feedback.textContent=e instanceof ApiFailure?
            `登记未确认（${e.code}），请重新读取节点状态。`:
            "登记结果未知；请核对控制面后再重试。";
        }
      },{cpu:"4",memoryGiB:"8",arch:"x86_64"});
    const editor=node("section",undefined,"panel");editor.append(node("h2","注册已有机器"),form,feedback);
    section.append(editor);
  });
}
async function resources(main:HTMLElement,view:"leases"|"topology"="leases"):Promise<void> {
  main.append(node("h1",view==="topology"?"拓扑摘要":"资源租约"));
  main.append(node("p","租约、固定池节点及拓扑来自服务端权威 JSON 投影；未知不能视为零或健康。","muted"));
  const principal={role:session!.principal.role,csrfToken:session!.csrfToken!};
  const target=node("section",undefined,"panel");
  main.append(target);
  if(view==="topology"){
    await new ResourceTopologyScreen({principal}).render(target);
  }else{
    await new ResourceLeasesScreen({principal}).render(target);
  }
}
async function settings(main:HTMLElement):Promise<void> {
  main.append(node("h1","默认配置"));
  const panel=node("section",undefined,"panel");main.append(panel);
  await requireData<SettingsFeed>(panel,api.settings,result=>{
    const notice=node("p","只能选择服务器实际配置的云厂商。修改由后端验证权限、CSRF 和数据边界。","muted");
    panel.replaceChildren(notice,metric("当前默认云厂商",result.defaults.provider||"不限"),
      metric("默认区域",result.defaults.regions.join(", ")||"未设置"));
    if(session?.principal.role!=="admin") {
      panel.append(node("p","当前角色为只读；修改设置需要管理员权限。","muted"));return;
    }
    const feedback=node("p","");feedback.setAttribute("role","status");
    const form=renderUiForm({
      id:"admin_defaults",title:"修改提交默认值",fields:result.schema.fields,
    },"保存配置",async values=>{
      try {
        await api.saveSettings({
          _csrf:session!.csrfToken!,revision:result.schema.revision,
          provider:values.provider??"",regions:values.regions??"",
          confirmReplaceStale:values.confirmReplaceStale==="true",
        });
        feedback.textContent="配置已保存并通过服务端验证。";
        feedback.className="status-healthy";
      }catch(error){
        feedback.textContent=error instanceof ApiFailure
          ? `保存失败（${error.code}），原有配置没有改变。`
          : "连接失败，无法确认保存结果；请先重新读取状态。";
        feedback.className="error";
      }
    },{provider:result.providers.includes(result.defaults.provider)?result.defaults.provider:"",
      regions:result.defaults.regions.join(", ")});
    panel.append(form,feedback);
  });
}
async function environments(main:HTMLElement,executionView:boolean):Promise<void> {
  const current=session!;
  const screenSession:EnvironmentScreenSession={
    csrfToken:current.csrfToken!,
    principal:{
      username:current.principal.username,
      role:current.principal.role,
      tenant:current.principal.tenant,
    },
  };
  const query=new URLSearchParams(window.location.search);
  const envId=query.get("id");
  if(envId!==null){
    if(query.size!==1||!/^[A-Za-z0-9_.:-]{1,128}$/.test(envId)){
      main.append(node("h1",executionView?"执行详情":"环境详情"));
      displayError(main,"环境 ID 无效；请从环境列表进入。");
      return;
    }
    await renderEnvironmentDetail(main,screenSession,envId);
    return;
  }
  const view=query.get("view");
  if(query.size!==0 && !(query.size===1 && !executionView && view==="build")){
    main.append(node("h1",executionView?"执行历史":"环境管理"));
    displayError(main,"查询参数无效；请从环境列表进入。");
    return;
  }
  await renderEnvironmentsScreen(main,screenSession,executionView?"executions":view==="build"?"build":"instances");
  if(executionView){
    const heading=main.querySelector("h1");
    if(heading)heading.textContent="执行历史 · 选择环境";
    const note=node("p","打开环境详情可查看执行记录、操作状态、结果与纯文本日志。","muted");
    if(heading)heading.after(note);else main.prepend(note);
  }
}
async function sshKeys(main:HTMLElement):Promise<void> {
  main.append(node("h1","SSH 公钥管理"));
  const panel=node("section");main.append(panel);
  await requireData<SshKeyFeed>(panel,api.sshKeys,result=>{
    if(!Array.isArray(result.keys)||!result.schema?.revision)throw Error("invalid_ssh_keys");
    const admin=session?.principal.role==="admin";
    const wrap=node("div",undefined,"table-wrap"),table=node("table");
    const header=node("tr");
    for(const title of ["名称","来源","默认","公钥预览","操作"])header.append(node("th",title));
    const thead=node("thead");thead.append(header);
    const tbody=node("tbody");
    for(const key of result.keys){
      const tr=node("tr");
      for(const value of [key.name,key.source==="env"?"环境变量（只读）":"手工添加",
        key.isDefault?"默认":"—",key.publicKeyPreview+"…"])tr.append(node("td",value));
      const actions=node("td");
      if(admin) {
        if(!key.isDefault) {
          const setDefault=node("button","设为默认");setDefault.className="secondary";
          setDefault.addEventListener("click",()=>{
            setDefault.disabled=true;
            void api.setDefaultSshKey(key.name,session!.csrfToken!).then(async()=>{
              main.replaceChildren();await sshKeys(main);
            }).catch(()=>{
              setDefault.disabled=false;
              panel.prepend(node("p","设置结果未确认，请重新读取公钥列表。","error"));
            });
          });
          actions.append(setDefault);
        }
        if(key.source==="manual") {
          const remove=node("button","删除");remove.className="secondary";
          remove.addEventListener("click",()=>{
            if(!window.confirm("确认删除公钥 "+key.name+"？"))return;
            remove.disabled=true;
            void api.deleteSshKey(key.name,session!.csrfToken!).then(async()=>{
              main.replaceChildren();await sshKeys(main);
            }).catch(()=>{
              remove.disabled=false;
              panel.prepend(node("p","删除结果未确认，请重新读取公钥列表。","error"));
            });
          });
          actions.append(remove);
        }
      }
      tr.append(actions);tbody.append(tr);
    }
    table.append(thead,tbody);wrap.append(table);
    panel.replaceChildren(node("p","仅管理 SSH 公钥，不读取私钥或访问本地文件。","muted"),wrap);
    if(!admin){
      panel.append(node("p","当前账号为只读，只有管理员可以修改公钥。","muted"));return;
    }
    const feedback=node("p");feedback.setAttribute("role","status");
    const form=renderUiForm({id:"ssh_public_key",title:"添加 SSH 公钥",fields:result.schema.fields},
      "添加公钥",async values=>{
        try {
          await api.addSshKey({_csrf:session!.csrfToken!,revision:result.schema.revision,
            name:values.name??"",publicKey:values.publicKey??"",
            makeDefault:values.makeDefault==="true"});
          main.replaceChildren();await sshKeys(main);
        }catch(e){
          feedback.className="error";
          feedback.textContent=e instanceof ApiFailure?
            "操作被拒绝（"+e.code+"），请核对公钥配置。":"结果未确认，请重新读取实际公钥列表。";
        }
      },{makeDefault:"false"});
    const add=node("div",undefined,"panel");
    add.append(node("h2","添加公钥"),form,feedback);panel.append(add);
  });
}
async function integrations(main:HTMLElement,view:"woodpecker"|"mcp"|"reports"|"verification"="woodpecker"):Promise<void> {
  if(view!=="woodpecker"){
    const titles={mcp:"MCP 状态",reports:"诊断报告",verification:"验证报告"};
    main.append(node("h1",titles[view]),node("p","只读展示服务端权威状态和证据；UNKNOWN 不等于健康。","muted"));
    const target=node("section",undefined,"panel");
    main.append(target);
    if(view==="mcp")await renderMcpScreen(target);
    if(view==="reports")await renderReportsScreen(target);
    if(view==="verification")await renderVerificationScreen(target);
    return;
  }
  main.append(node("h1","Woodpecker"));
  const status=node("section"),settingsPanel=node("section",undefined,"panel");
  main.append(status,settingsPanel);
  await requireData<WoodpeckerStatus>(status,api.woodpeckerStatus,result=>{
    const running=result.scalerRunning===null?"未知 / 未注入":result.scalerRunning?"运行中":"已停止";
    const configured=result.configured==="yes"?"已配置":result.configured==="no"?"未配置":"配置不可验证";
    const cards=node("div",undefined,"cards");
    cards.append(metric("连接配置",configured),metric("扩缩容",running),
      metric("执行器租约","未知 / 待控制面确认"));
    status.replaceChildren(cards);
    if(session?.principal.role!=="admin")return;
    if(result.scalerRunning===null){
      status.append(node("p","当前部署未提供可控的扩缩容组件。","muted"));return;
    }
    const action=node("button",result.scalerRunning?"停止扩缩容":"启动扩缩容");
    const feedback=node("p");feedback.setAttribute("role","status");
    action.addEventListener("click",()=>{
      const start=!result.scalerRunning;
      if(!window.confirm(start?"确认启动 Woodpecker 自动扩缩容？":"确认停止 Woodpecker 自动扩缩容？"))return;
      action.disabled=true;
      void (start?api.startWoodpeckerScaler(session!.csrfToken!):
        api.stopWoodpeckerScaler(session!.csrfToken!)).then(async()=>{
        main.replaceChildren();await integrations(main);
      }).catch(e=>{
        feedback.className="error";
        feedback.textContent=e instanceof ApiFailure?
          `命令结果未确认（${e.code}）。请重新获取权威状态。`:
          "控制面不可用；请重新获取权威状态。";
        action.disabled=false;
      });
    });
    status.append(action,feedback);
  });
  await requireData<CiConnectionFeed>(settingsPanel,api.woodpeckerSettings,result=>{
    const values=result.values;
    settingsPanel.replaceChildren(node("h2","CI 连接设置"),
      node("p","管理 Token 和 Agent 密钥不从服务器回显；留空表示保留原值。","muted"),
      metric("管理 Token",values.apiTokenConfigured?"已配置":"未配置"),
      metric("预分配 Agent Tokens",values.preProvisionedTokensConfigured?"已配置":"未配置"));
    if(session?.principal.role!=="admin"){
      settingsPanel.append(node("p","当前角色只有读取权限。","muted"));return;
    }
    const initial={
      serverUrl:values.serverUrl,agentServerUrl:values.agentServerUrl,
      agentImage:values.agentImage,
    };
    const feedback=node("p");feedback.setAttribute("role","status");
    const form=renderUiForm({id:"woodpecker_connection",title:"配置连接",
      fields:result.schema.fields},"保存连接",async values=>{
      try{
        await api.saveWoodpeckerSettings({
          _csrf:session!.csrfToken!,revision:result.schema.revision,
          serverUrl:values.serverUrl??"",agentServerUrl:values.agentServerUrl??"",
          agentImage:values.agentImage??"",apiToken:values.apiToken??"",
          preProvisionedTokens:values.preProvisionedTokens??"",
        });
        main.replaceChildren();await integrations(main);
      }catch(e){
        feedback.className="error";
        feedback.textContent=e instanceof ApiFailure?
          `保存被拒绝（${e.code}）。原配置保持不变。`:
          "连接异常；无法确认保存结果，请重新读取。";
      }
    },initial);
    settingsPanel.append(form,feedback);
  });
}
async function tokens(main:HTMLElement):Promise<void> {
  main.append(node("h1","API 令牌"));
  main.append(node("p","令牌仅在签发的本次响应中显示；后续列表不会再次展示明文。","muted"));
  const panel=node("section");main.append(panel);
  await requireData<TokenFeed>(panel,api.tokens,feed=>{
    if(!Array.isArray(feed.tokens))throw Error("invalid_tokens");
    const header=node("div",undefined,"table-wrap"),table=node("table");
    const thead=node("thead"),tr=node("tr");
    for(const label of ["ID","名称","角色","状态","创建时间","操作"])tr.append(node("th",label));
    thead.append(tr);const tbody=node("tbody");
    for(const token of feed.tokens) {
      const row=node("tr");
      for(const value of [String(token.id),token.name,roleLabel(token.role),token.revoked?"已吊销":"有效",token.createdAt])
        row.append(node("td",value));
      const action=node("td");
      if(!token.revoked){
        const btn=node("button","吊销");btn.className="secondary";
        btn.addEventListener("click",()=>{
          if(!window.confirm(`确认吊销令牌 ${token.name}？此操作不可撤销。`))return;
          btn.disabled=true;
          void api.revokeToken(token.id,session!.csrfToken!).then(()=>{
            main.replaceChildren();return tokens(main);
          }).catch(()=>{
            btn.disabled=false;const warning=node("p","吊销结果未知，请刷新真实令牌列表。","error");
            panel.prepend(warning);
          });
        });
        action.append(btn);
      }
      row.append(action);tbody.append(row);
    }
    table.append(thead,tbody);header.append(table);panel.replaceChildren(header);
    const feedback=node("p");feedback.setAttribute("role","status");
    const credential=node("div");credential.setAttribute("role","status");
    const form=renderUiForm({id:"token_create",title:"签发令牌",fields:feed.schema.fields},
      "签发并显示一次",async values=>{
        try {
          const minted=await api.createToken({_csrf:session!.csrfToken!,revision:feed.schema.revision,
            name:values.name??"",role:values.role??""});
          credential.replaceChildren(node("strong","请立即复制保存，关闭页面后无法再次查看："),
            node("pre",minted.token));
          feedback.textContent="已签发，令牌仅在此处显示一次。";feedback.className="status-healthy";
        }catch(e){
          feedback.className="error";feedback.textContent=e instanceof ApiFailure
            ? `签发失败（${e.code}）`:"网络异常，签发结果不确定，请先核实列表。";
        }
      });
    const formPanel=node("div",undefined,"panel");formPanel.append(node("h2","签发新 Token"),form,feedback,credential);
    panel.append(formPanel);
  });
}
async function audit(main:HTMLElement):Promise<void> {
  main.append(node("h1","审计日志"));
  const panel=node("section");main.append(panel);
  await requireData<AuditFeed>(panel,api.audit,feed=>{
    if(!Array.isArray(feed.entries))throw Error("invalid_audit");
    panel.replaceChildren(renderTable(["时间","操作者","动作","对象","说明"],
      feed.entries.map(e=>[e.at,e.actor,e.action,e.target,e.detail])));
  });
}
// SEP04-C (#730): identity screens draw through the typed host seam defined
// in screens/identity/types.ts (type-only import; erased at build time).
const identityHost: IdentityScreenHost = {
  session: () => session,
  node,
  requireData,
  renderTable,
  loginView,
};
async function identityUsers(main:HTMLElement,host:IdentityScreenHost):Promise<void> {
  const { node, requireData, renderTable } = host;
  main.append(node("h1","用户与权限"));
  main.append(node("p","状态变更需确认；密码重置将撤销目标用户的已有会话。新用户自动归属当前管理员租户。","muted"));
  const panel=node("section");main.append(panel);
  await requireData(panel,async():Promise<{feed:UsersFeed;forms:IdentityForms}>=>({
    feed:await api.users(),forms:await api.identityForms(),
  }),({feed,forms})=>{
    if(!feed.ok||!Array.isArray(feed.users))throw Error("invalid_users");
    if(!forms.ok||!forms.account?.revision||!Array.isArray(forms.account.fields))
      throw Error("invalid_identity_forms");
    panel.replaceChildren(node("p",`当前租户：${feed.tenant}；只显示本租户成员。`,"muted"),
      renderTable(["用户名","角色","状态","创建时间"],
        feed.users.map(u=>[u.username,roleLabel(u.role),u.disabled?"已禁用":"已启用",u.createdAt.slice(0,10)])));
    if(host.session()?.principal.role!=="admin"){
      panel.append(node("p","当前账号无用户管理权限。","muted"));return;
    }
    const csrf=host.session()?.csrfToken;
    if(!csrf){
      panel.append(node("p","当前会话缺少 CSRF 凭据；拒绝显示创建和修改表单。","error"));return;
    }
    if(forms.create?.revision&&Array.isArray(forms.create.fields)){
      const createPanel=node("section",undefined,"panel");
      createPanel.append(node("h2","创建用户"),
        node("p","用户名、初始密码与角色由服务端 schema 定义；租户只能来自当前登录管理员。","muted"));
      renderCreateUserForm(createPanel,csrf,forms.create,user=>{
        main.replaceChildren();
        void identityUsers(main,host).then(()=>{
          main.prepend(node("p",`用户 ${user.username} 已创建；列表已刷新。`,"status-good"));
        });
      });
      panel.append(createPanel);
    }else{
      panel.append(node("p","创建用户 schema 不可用；当前不开放创建操作。","error"));
    }
    const reset=forms.reset;
    if(!reset?.revision||!Array.isArray(reset.fields)){
      panel.append(node("p","用户密码重置 schema 不可用；现有用户修改操作已关闭。","error"));return;
    }
    const management=node("section",undefined,"panel");
    management.append(node("h2","管理现有用户"),
      node("p","启用/禁用与密码重置立即生效；目标用户的已有会话被撤销。","muted"));
    for(const [index,user] of feed.users.entries()){
      if(user.username===host.session()?.principal.username)continue;
      const details=node("details");
      details.append(node("summary",user.username+" · "+(user.disabled?"已禁用":"已启用")));
      const feedback=node("p");feedback.setAttribute("role","status");
      const toggle=node("button",user.disabled?"启用用户":"禁用用户");
      toggle.type="button";toggle.className="secondary";
      toggle.addEventListener("click",()=>{
        const disabled=!user.disabled;
        if(!window.confirm((disabled?"禁用":"启用")+"用户 "+user.username+"？"))return;
        toggle.disabled=true;
        void api.setUserStatus(user.username,csrf,disabled,Boolean(user.disabled)).then(async()=>{
          main.replaceChildren();await identityUsers(main,host);
        }).catch(e=>{
          toggle.disabled=false;feedback.className="error";
          feedback.textContent=e instanceof ApiFailure?
            "操作被拒绝（"+e.code+"），请重新获取用户状态。":
            "操作结果未知；请重新获取用户状态。";
        });
      });
      const form=renderUiForm({id:"user_reset_"+index,title:"重置用户密码",fields:reset.fields},
        "重置密码",async values=>{
          if(!window.confirm("确认重置 "+user.username+" 的登录密码？"))return;
          try{
            await api.resetUserPassword(user.username,csrf,reset.revision,values.password??"");
            main.replaceChildren();await identityUsers(main,host);
            main.prepend(node("p","密码已更新，目标已有会话失效。","muted"));
          }catch(e){
            feedback.className="error";
            feedback.textContent=e instanceof ApiFailure?
              "密码重置失败（"+e.code+"）。":"结果未知；请核对连接。";
          }
        });
      details.append(toggle,form,feedback);management.append(details);
    }
    panel.append(management);
  });
}
async function identityAccount(main:HTMLElement,host:IdentityScreenHost):Promise<void> {
  const { node, requireData, loginView } = host;
  main.append(node("h1","我的账号"));
  const panel=node("section",undefined,"panel");main.append(panel);
  await requireData<IdentityForms>(panel,api.identityForms,forms=>{
    if(!forms.ok||!forms.account?.revision||!Array.isArray(forms.account.fields))
      throw Error("invalid_account_schema");
    const profile=host.session()!.principal;
    const feedback=node("p");feedback.setAttribute("role","status");
    panel.replaceChildren(
      node("p",profile.username+" · "+profile.role+" · 租户 "+profile.tenant,"muted"),
      node("p","更新密码后会撤销现有会话，请重新登录。","muted"),
      renderUiForm({id:"account_password",title:"更改我的密码",fields:forms.account.fields},
        "更新密码",async values=>{
          try{
            await api.changeOwnPassword(host.session()!.csrfToken!,forms.account.revision,
              values.oldPassword??"",values.newPassword??"");
            loginView("密码已更新，旧会话已撤销，请重新登录。");
          }catch(e){
            feedback.className="error";
            feedback.textContent=e instanceof ApiFailure?
              "更新失败（"+e.code+"）。" :"结果无法确认；请重新登录或核对连接。";
          }
        }),feedback);
  });
}
async function renderRoute():Promise<void> {
  const context=session;
  if(!context){ loginView();return; }
  const route=window.location.pathname as Route;
  const safeRoute=(route in ROUTES && (route!=="/capabilities"||context.capabilities.v06Projection) &&
    (route!=="/audit"||context.principal.role==="admin") &&
    (route!=="/users"||context.principal.role==="admin") &&
    (route!=="/tokens"||context.principal.role!=="viewer"))
    ? route:"/";
  const layout=shell(context);
  root!.replaceChildren(layout);
  // R2 shell computes the active nav item, including ?view= subpages.
  const main=layout.querySelector<HTMLElement>("#main")!;
  if(safeRoute==="/search")await searchPage(main);
  else if(safeRoute==="/jobs"){
    const query=new URLSearchParams(window.location.search);
    const id=query.get("id");
    if(id!==null) {
      if(query.size!==1||!/^[A-Za-z0-9_.:-]{1,128}$/.test(id))
        displayError(main,"任务 ID 无效；请从任务列表进入。");
      else await jobDetail(main,id);
    }else await jobs(main);
  }
  else if(safeRoute==="/environments")await environments(main,false);
  else if(safeRoute==="/executions")await environments(main,true);
  else if(safeRoute==="/resources"){
    const query=new URLSearchParams(window.location.search);
    const view=query.get("view");
    if(view!==null&&(query.size!==1||view!=="topology"))
      displayError(main,"资源页面参数无效；请从左侧导航进入。");
    else await resources(main,view==="topology"?"topology":"leases");
  }
  else if(safeRoute==="/pool")await pool(main);
  else if(safeRoute==="/images")await images(main);
  else if(safeRoute==="/settings")await settings(main);
  else if(safeRoute==="/ssh-keys")await sshKeys(main);
  else if(safeRoute==="/audit")await audit(main);
  else if(safeRoute==="/users")await identityUsers(main,identityHost);
  else if(safeRoute==="/account")await identityAccount(main,identityHost);
  else if(safeRoute==="/tokens")await tokens(main);
  else if(safeRoute==="/integrations"){
    const query=new URLSearchParams(window.location.search);
    const view=query.get("view");
    if(view!==null&&(query.size!==1||!["mcp","reports","verification"].includes(view)))
      displayError(main,"集成页面参数无效；请从左侧导航进入。");
    else await integrations(main,view==="mcp"||view==="reports"||view==="verification"?view:"woodpecker");
  }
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
