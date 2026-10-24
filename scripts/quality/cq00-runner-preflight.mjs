#!/usr/bin/env node
/** Read-only CQ00 container preflight. No package installation or tree writes.
 * Requires actual rootless container, exact readonly checkout+storage mounts,
 * frozen dependencies already present, and Vite/Vitest runner loader support.
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const fail=(reason)=>{process.stderr.write("CQ00_PRECHECK_BLOCKED "+reason+"\n");process.exit(2);};
if(process.platform!=="linux"||!process.getuid||process.getuid()===0)
  fail("NONROOT_LINUX_REQUIRED");
if(!process.versions.node.startsWith("24."))fail("NODE24_REQUIRED");
if(process.cwd()!=="/work")fail("EXACT_WORKTREE_PATH_REQUIRED");
if(!existsSync("/.dockerenv")&&!existsSync("/run/.containerenv"))
  fail("CONTAINER_REQUIRED");
const mounts=readFileSync("/proc/self/mountinfo","utf8").split("\n").map(x=>x.split(" "));
for(const mountpoint of ["/work","/var/lib/ecf/storage"]){
  const row=mounts.find(a=>a[4]===mountpoint);
  if(!row||!row[5].split(",").includes("ro"))fail("READONLY_BIND_MISSING_"+mountpoint);
}
if(readFileSync("/var/lib/ecf/storage/.cq00-isolated-fixture","utf8").trim()!=="CQ00_ISOLATED_DATA_ONLY")
  fail("STORAGE_SENTINEL_MISSING");
const vitest=join("/work","node_modules/vitest/vitest.mjs");
if(!existsSync(vitest))fail("FROZEN_DEPENDENCIES_NOT_AVAILABLE");
const help=spawnSync(process.execPath,[vitest,"--help"],{
  cwd:"/work",env:{...process.env,CI:"1"},encoding:"utf8",timeout:15000,maxBuffer:256*1024,
});
if(help.status!==0||!((help.stdout??"")+"\n"+(help.stderr??"")).includes("configLoader"))
  fail("VITEST_CONFIG_RUNNER_UNSUPPORTED");
process.stdout.write(JSON.stringify({
  schema:"runx/cq00/readonly-runner-preflight-v1",status:"PASS",
  node:process.version,uid:process.getuid(),source_readonly:true,
  storage_readonly:true,vitest_config_loader:"runner",
  qualification:"RUNNER_PRECHECK_ONLY_NOT_PRODUCT_VALIDATION",
})+"\n");
