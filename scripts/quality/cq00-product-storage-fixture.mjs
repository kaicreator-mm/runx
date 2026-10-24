#!/usr/bin/env node
/** Creates ONLY a disposable filesystem fixture under OS tmpdir. Caller
 * owns cleanup after running a container; prints one safe path for bind mount.
 * Never accepts a host target path or modifies /var/lib/ecf/storage. */
import { mkdtemp, mkdir, writeFile, symlink, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const n=Number(process.argv[2]??1000);
if(![0,1000,10000,10001].includes(n))throw Error("CQ00 storage entries=0,1000,10000,10001");
const root=await mkdtemp(join(tmpdir(),"cq00-product-storage-"));
const job=join(root,"jobs","cq00-job");
const artifacts=join(job,"artifacts"),reports=join(root,"reports");
await mkdir(artifacts,{recursive:true});await mkdir(reports,{recursive:true});
for(let i=0;i<n;i++) await writeFile(join(artifacts,"artifact-"+String(i).padStart(5,"0")),
  "CQ00 disposable fixture only\n");
await mkdir(join(root,"evidence"));
for(let i=0;i<100;i++)await writeFile(join(reports,"report-"+i+".json"),
  JSON.stringify({verification:"CQ00 synthetic",i}));
await writeFile(join(reports,"oversize-report.json"),
  JSON.stringify({verification:"CQ00",padding:"X".repeat(1024*1024+1)}));
await writeFile(join(root,".cq00-isolated-fixture"),"CQ00_ISOLATED_DATA_ONLY\n");
await symlink("artifacts",join(job,"source-symlink-inside-root"));
// 33 nested directories under an actual counted kind. A final file proves
// whether the current synchronous walker observes depth or silently skips it.
let deep=artifacts;
for(let i=0;i<33;i++){
  deep=join(deep,"level-"+String(i).padStart(2,"0"));
  await mkdir(deep);
}
await writeFile(join(deep,"deep-evidence.txt"),"CQ00 depth33 synthetic evidence\n");
const denied=join(job,"logs");
await mkdir(denied);
await writeFile(join(denied,"inaccessible-log.txt"),"CQ00 test log only\n");
await chmod(denied,0);
await writeFile(join(root,".cq00-fixture.json"),JSON.stringify({
  kind:"cq00-isolated-storage-v1",entries:n,expected_artifact_files:n+1,
  depth:33,permission_test:"chmod-000",symlink_test:"within-mount",
  denied_log_files:1, reports:100,oversize_report_bytes_min:1024*1024+1,
})+"\n");
process.stdout.write(root+"\n");
// Caller MUST chmod denied back to 0700 and delete root in shell trap.
// Output path is not evidence of the Admin product having been tested.
