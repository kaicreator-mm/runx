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
const denied=join(job,"logs-permission-denied");
await mkdir(denied);
await chmod(denied,0);
process.stdout.write(root+"\n");
// Caller MUST chmod denied back to 0700 and delete root in shell trap.
// Output path is not evidence of the Admin product having been tested.
