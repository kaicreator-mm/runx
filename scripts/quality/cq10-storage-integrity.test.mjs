import test from "node:test";
import assert from "node:assert/strict";
import {classifyV061StorageHtml, classifyV061StorageObservation} from "./cq10-storage-integrity.mjs";

const card = (label,value) =>
  '<div class="card"><div class="num">'+value+'</div><div class="lbl">'+label+'</div></div>';
const heading = "<h1>存储（管理员范围内的本地检查）</h1>";
const stateText = {
  complete:"完整",truncated:"不完整（截断）",unavailable:"不可用（未知）",
};
const page = (state,details="") =>
  heading + '<p class="muted">检查状态：'+stateText[state]+
  '。文件路径范围：/sensitive/tenant/ONLYSECRET。此处不按目录名推断租户归属。</p>'+details;
const allCards = () => card("总占用","1.0 MB")+card("任务目录","1")+
  card("产物文件","10001")+card("日志文件","0");
const partial = () => '<p class="muted">未获得可信总量：EACCES。已检查条目数 12，错误 1；请勿将未知解读为零。</p>';

test("CQ10 final complete is finite and never echoes raw path/secrets",()=>{
  const result=classifyV061StorageHtml(page("complete",'<div class="cards">'+allCards()+'</div>'));
  assert.deepEqual(result,{valid:true,state:"complete",
    cards:{"总占用":"1.0 MB","任务目录":"1","产物文件":"10001","日志文件":"0"},
    totals_trust:"PRODUCT_REPORTED_COMPLETE_NOT_INDEPENDENTLY_VERIFIED"});
  assert.doesNotMatch(JSON.stringify(result),/ONLYSECRET|sensitive|tenant/);
});
test("CQ10 final truncated and unavailable carry no totals",()=>{
  for(const state of ["truncated","unavailable"]){
    assert.deepEqual(classifyV061StorageHtml(page(state,partial())),{
      valid:true,state,cards:null,totals_trust:"UNKNOWN_DO_NOT_INFER_ZERO"});
  }
});
test("CQ10 does not confuse historical CQ00 title and new title",()=>{
  assert.deepEqual(classifyV061StorageHtml('<h1>存储（产物与日志）</h1>'+allCards()),{
    valid:false,reason:"STORAGE_ROUTE_IDENTITY_MISSING"});
});
test("CQ10 rejects untrusted body, ambiguous state and fabricated completeness",()=>{
  assert.deepEqual(classifyV061StorageHtml(null),{valid:false,reason:"STORAGE_BODY_INVALID"});
  assert.deepEqual(classifyV061StorageHtml("x".repeat(262145)),{valid:false,reason:"STORAGE_BODY_INVALID"});
  assert.deepEqual(classifyV061StorageHtml("<h1>other</h1>"),{valid:false,reason:"STORAGE_ROUTE_IDENTITY_MISSING"});
  assert.deepEqual(classifyV061StorageHtml(heading+heading),{valid:false,reason:"STORAGE_ROUTE_IDENTITY_MISSING"});
  assert.deepEqual(classifyV061StorageHtml(page("complete")),{
    valid:false,reason:"STORAGE_COMPLETE_CARDS_MISSING"});
  assert.deepEqual(classifyV061StorageHtml(heading+"检查状态：完整。检查状态：不可用（未知）。"),{
    valid:false,reason:"STORAGE_STATE_AMBIGUOUS"});
  assert.deepEqual(classifyV061StorageHtml(page("truncated",partial()+allCards())),{
    valid:false,reason:"STORAGE_PARTIAL_WITH_AGGREGATES"});
  assert.deepEqual(classifyV061StorageHtml(page("unavailable")),{
    valid:false,reason:"STORAGE_PARTIAL_WARNING_MISSING"});
});
test("CQ10 finite cards refuse invalid/duplicate allowed labels",()=>{
  const start=page("complete",allCards());
  assert.deepEqual(classifyV061StorageHtml(start+card("任务目录","9")),{
    valid:false,reason:"STORAGE_CARDS_INVALID"});
  assert.deepEqual(classifyV061StorageHtml(start.replace("10001","infinite")),{
    valid:false,reason:"STORAGE_CARDS_INVALID"});
  assert.equal(classifyV061StorageHtml(start+card("unknown-owner","secret")).valid,true);
});
test("CQ10 role-denied response never qualifies as observable admin storage",()=>{
  const html=page("complete",allCards());
  for(const role of ["viewer","operator",null]){
    assert.deepEqual(classifyV061StorageObservation({
      kind:"response",status:200,auth_role:role,body_truncated:false,body:html}),{
        valid:false,reason:"STORAGE_ADMIN_ROLE_NOT_PROVEN"});
  }
  for(const status of [401,403,404,302,500]){
    assert.deepEqual(classifyV061StorageObservation({
      kind:"response",status,auth_role:"admin",body_truncated:false,body:html}),{
        valid:false,reason:"STORAGE_STATUS_INVALID"});
  }
  assert.deepEqual(classifyV061StorageObservation({
    kind:"response",status:200,auth_role:"admin",body_truncated:true,body:html}),{
      valid:false,reason:"STORAGE_BODY_TRUNCATED_OR_UNKNOWN"});
  assert.equal(classifyV061StorageObservation({
    kind:"response",status:200,auth_role:"admin",body_truncated:false,body:html}).valid,true);
});
