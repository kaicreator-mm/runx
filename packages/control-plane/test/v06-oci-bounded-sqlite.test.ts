/** CQ04 real SQLite: canonical OCI identity index, all-tenant ambiguity and compatibility. */
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RuntimeRevisionRecordSchema } from "@ecf/contracts";
import type { RuntimeRevisionRecord } from "@ecf/contracts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { resolveV06OciAssignment } from "../src/v06-oci-assignment-owner.ts";

const IMAGE="registry.internal/tenant-a/cq04";
const DIGEST=`sha256:${"a".repeat(64)}`;
const REF={image:IMAGE,digest:DIGEST};
const TENANT="tenant-a";
const INDEX="idx_runtime_revision_oci_record_identity";

function ready(overrides: Record<string, unknown> = {}): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version:"0.4.0-rt001-r1",
    revision_id:"revision-1", tenant:TENANT, visibility:"tenant",
    source_kind:"dockerfile",source_id:"source-1",build_id:"operation-1",
    prebuilt_index:null,platform:"linux/amd64",
    repository:IMAGE,manifest_digest:DIGEST,
    manifest_media_type:"application/vnd.oci.image.manifest.v1+json",
    config_image_id:null,requirements:{kernel_min:null,libc:null},
    provenance_ref:null,evidence_ref:null,
    created_at:"2026-10-14T00:00:00.000Z",state:"READY",
    publication:{complete:true,platform_verified:true,verified_at:"2026-10-14T00:00:00.000Z"},
    build_token:"token-1",input_fingerprint:"fingerprint-1",error:null,
    ...overrides,
  });
}

function fixture(run: (file: string) => void): void {
  const dir=mkdtempSync(join(tmpdir(),"runx-cq04-"));
  const file=join(dir,"store.sqlite");
  try {
    const store=new SqliteStore(file);
    store.close();
    run(file);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
function insertRaw(db: DatabaseSync, data: RuntimeRevisionRecord,
  columns: Partial<Record<"source_kind"|"repository"|"manifest_digest"|"tenant",string>> = {},
  jsonValue: string = JSON.stringify(data)): void {
  db.prepare(
    `INSERT INTO runtime_revisions (revision_id,tenant,state,source_kind,source_id,build_id,prebuilt_index,repository,manifest_digest,platform,record_json,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    data.revision_id,columns.tenant ?? data.tenant,data.state,
    columns.source_kind ?? data.source_kind,data.source_id ?? null,data.build_id ?? null,
    data.prebuilt_index ?? null,columns.repository ?? data.repository ?? null,
    columns.manifest_digest ?? data.manifest_digest ?? null,data.platform,jsonValue,data.created_at,
  );
}
function decision(store: SqliteStore, tenant=TENANT, deployment: string|null=TENANT) {
  return resolveV06OciAssignment({
    store,ref:REF,jobTenant:tenant,deploymentTenant:deployment,
  });
}

describe("CQ04 canonical JSON index on actual file-backed SQLite", () => {
  it("finds canonical record_json even when redundant source/repository/digest columns disagree", () => fixture(file => {
    const db=new DatabaseSync(file);
    try {
      insertRaw(db,ready(),{source_kind:"prebuilt",repository:"redundant-wrong",manifest_digest:"sha256:wrong"});
    } finally { db.close(); }
    const store=new SqliteStore(file);
    try {
      const found=store.findOciRevisions(IMAGE,DIGEST);
      expect(found.map(r=>r.revision_id)).toEqual(["revision-1"]);
      expect(decision(store)).toMatchObject({kind:"qualified",ticket:{revision_id:"revision-1"}});
      expect(store.findOciRevisions("redundant-wrong","sha256:wrong")).toEqual([]);
      expect(decision(store,"foreign")).toEqual({kind:"blocked",reason:"DEPLOYMENT_TENANT_MISMATCH"});
    } finally { store.close(); }
  }));

  it("uses all tenants without early narrowing and returns at most two identity candidates", () => fixture(file => {
    const db=new DatabaseSync(file);
    try {
      insertRaw(db,ready());
      insertRaw(db,ready({revision_id:"revision-2",tenant:"foreign",visibility:"shared"}));
      insertRaw(db,ready({revision_id:"revision-3",tenant:"another",visibility:"shared"}));
    } finally { db.close(); }
    const store=new SqliteStore(file);
    try {
      expect(store.findOciRevisions(IMAGE,DIGEST)).toHaveLength(2);
      expect(decision(store)).toEqual({kind:"blocked",reason:"AMBIGUOUS_BUILD_IDENTITY"});
    } finally { store.close(); }
  }));

  it("preserves zero/foreign-only/pending outcomes and the authenticated pre-read guard", () => fixture(file => {
    let store=new SqliteStore(file);
    try { expect(decision(store)).toEqual({kind:"not-managed"}); } finally {store.close();}
    const db=new DatabaseSync(file);
    try { insertRaw(db,ready({tenant:"foreign",visibility:"shared"})); } finally {db.close();}
    store=new SqliteStore(file);
    try {
      const read=store.findOciRevisions.bind(store);
      let calls=0;
      const guarded={findOciRevisions:(repo:string,digest:string)=>{
        calls++;return read(repo,digest);
      }};
      expect(resolveV06OciAssignment({
        store:guarded,ref:REF,jobTenant:"foreign",deploymentTenant:TENANT,
      })).toEqual({kind:"blocked",reason:"DEPLOYMENT_TENANT_MISMATCH"});
      expect(calls).toBe(0);
      expect(decision(store)).toEqual({kind:"blocked",reason:"AMBIGUOUS_BUILD_IDENTITY"});
    }finally { store.close(); }
  }));

  it("malformed matching canonical records fail closed rather than granting a ticket", () => fixture(file => {
    const db=new DatabaseSync(file);
    try {
      const incomplete=JSON.stringify({source_kind:"dockerfile",repository:IMAGE,manifest_digest:DIGEST});
      insertRaw(db,ready(),{},incomplete);
    } finally {db.close();}
    const store=new SqliteStore(file);
    try {
      expect(()=>store.findOciRevisions(IMAGE,DIGEST)).toThrow();
      expect(decision(store)).toEqual({kind:"unavailable",reason:"OCI_STORE_UNAVAILABLE"});
    } finally {store.close();}
  }));

  it("nonunique index is idempotent across reopen and SQL plan uses actual expression index", () => fixture(file => {
    const db=new DatabaseSync(file);
    const before=(db.prepare("PRAGMA user_version").get() as {user_version:number}).user_version;
    try {
      db.exec("BEGIN IMMEDIATE");
      const record=ready({repository:"registry.internal/filler",manifest_digest:`sha256:${"b".repeat(64)}`});
      for(let i=0;i<10_000;i++) {
        insertRaw(db,{...record,revision_id:`filler-${i}`}, {repository:"redundant-drift"});
      }
      insertRaw(db,ready());
      db.exec("COMMIT");
      const plan=db.prepare(
        `EXPLAIN QUERY PLAN SELECT record_json FROM runtime_revisions
         WHERE json_extract(record_json,'$.source_kind')='dockerfile'
           AND json_extract(record_json,'$.repository')=?
           AND json_extract(record_json,'$.manifest_digest')=?
         LIMIT 2`,
      ).all(IMAGE,DIGEST) as {detail:string}[];
      expect(plan.some(p=>p.detail.includes(INDEX))).toBe(true);
      expect((db.prepare("PRAGMA user_version").get() as {user_version:number}).user_version).toBe(before);
    } finally {db.close();}
    const store=new SqliteStore(file);
    try {expect(store.findOciRevisions(IMAGE,DIGEST)).toHaveLength(1);} finally {store.close();}
    // Simulates old-source compatibility: unknown nonunique index may be absent,
    // reopening current source only restores it; no schema version increment.
    const rollback=new DatabaseSync(file);
    try { rollback.exec(`DROP INDEX IF EXISTS ${INDEX}`); } finally {rollback.close();}
    const reopened=new SqliteStore(file);
    try {expect(reopened.findOciRevisions(IMAGE,DIGEST)).toHaveLength(1);} finally {reopened.close();}
  }));
});
