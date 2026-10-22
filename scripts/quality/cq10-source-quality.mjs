#!/usr/bin/env node
/**
 * CQ10 source quality report: actual current repo inventory + potential
 * runtime import cycles. Baseline evidence is accepted only from a separate
 * explicit CQ00 inventory and exact source SHA; never silently synthesize it.
 * Usage: node scripts/quality/cq10-source-quality.mjs
 *        [--root DIR] [--baseline-cq00-json FILE --baseline-sha SHA]
 */
import {readFile} from "node:fs/promises";
import {resolve,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {inventory} from "./cq00-ast.mjs";
import {inspectRuntimeEsmGraph} from "./cq10-runtime-graph.mjs";
const ownRoot=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
const shaPattern=/^[a-f0-9]{40}$/;
function arg(flag) {
  const pos=process.argv.indexOf(flag);
  return pos<0?null:process.argv[pos+1];
}
function pin(root) {
  const sha=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
  if(!shaPattern.test(sha))throw Error("SOURCE_SHA_NOT_GIT40");
  return sha;
}
export function summarizeInventory(final,baseline=null) {
  if(final?.schema!=="runx/cq00/source-inventory-v1")
    throw Error("FINAL_INVENTORY_SCHEMA_INVALID");
  const sorted=[...final.files].sort((a,b)=>b.branchSites-a.branchSites||a.path.localeCompare(b.path));
  const baseMap=new Map(baseline?.files?.map(x=>[x.path,x])??[]);
  if(baseline&&baseline.schema!=="runx/cq00/source-inventory-v1")
    throw Error("BASELINE_INVENTORY_SCHEMA_INVALID");
  const paths=new Set([...final.files.map(x=>x.path),...baseMap.keys()]);
  const deltas=[...paths].sort().map(path=>{
    const before=baseMap.get(path),after=final.files.find(x=>x.path===path);
    return {path,
      text_lines_before:before?.lines??0,text_lines_after:after?.lines??0,
      branchSites_before:before?.branchSites??0,branchSites_after:after?.branchSites??0,
      status:!before?"added":!after?"removed":"present"};
  }).filter(x=>x.text_lines_before!==x.text_lines_after||
      x.branchSites_before!==x.branchSites_after||x.status!=="present");
  return {
    schema:"runx/cq10/source-quality-v1",
    metric:"CQ00 typescript-ast branchSites NOT cyclomatic complexity",
    final:{file_count:final.total_files,text_lines:final.total_text_lines,
      branchSites:final.total_branch_sites,functions:final.total_functions,
      hotspots:sorted.slice(0,15).map(f=>({path:f.path,lines:f.lines,
        branchSites:f.branchSites,functions:f.functions}))},
    baseline:baseline?{state:"PROVIDED_EXACT_SOURCE",file_count:baseline.total_files,
      text_lines:baseline.total_text_lines,branchSites:baseline.total_branch_sites}:
      {state:"NOT_RUN_NO_BASELINE_FILE"},
    source_changes:baseline?deltas:[],
    semantic_responsibility_movement:"NOT_DEDUCIBLE_FROM_LINES_OR_AST_COUNTS",
  };
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const root=resolve(arg("--root")??ownRoot);
  const baselineFile=arg("--baseline-cq00-json");
  const baselineSha=arg("--baseline-sha");
  if(Boolean(baselineFile)!==Boolean(baselineSha))
    throw Error("BASELINE_FILE_AND_SHA_REQUIRED_TOGETHER");
  if(baselineSha&&!shaPattern.test(baselineSha))throw Error("BASELINE_SHA_INVALID");
  const currentSha=pin(root),current=await inventory(root);
  const baseline=baselineFile?JSON.parse(await readFile(resolve(baselineFile),"utf8")):null;
  const report=summarizeInventory(current,baseline);
  const graph=await inspectRuntimeEsmGraph(root);
  process.stdout.write(JSON.stringify({
    schema:"runx/cq10/quality-report-v1",actual_source_sha:currentSha,
    baseline_source_sha:baselineSha??null,structural:report,
    esm:{source:"static source AST",node_count:graph.node_count,
      edge_count:graph.edge_count,cycle_groups:graph.cycles,
      unresolved:graph.unknown,completeness:graph.completeness},
    benchmark_status:"NOT_RUN_LOCAL_PHYSICAL_REQUIRED",
    qualification:"SOURCE_ANALYSIS_ONLY_NOT_RELEASE_OR_RUNTIME_PROOF",
  },null,2)+"\n");
}
