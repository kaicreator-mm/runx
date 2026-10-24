/** CQ07B: real nonroot Linux report IO, bounds, secret sanitization and role parity. */
import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { listLocalReports, readLocalReport } from "../src/inspection/local-reports.ts";
import { createReadReportsHandler, createReadReportFileHandler } from "../src/routes/read-operations.ts";
import type { OperationsReadPorts } from "../src/routes/read-operations.ts";

const isLinux = process.platform === "linux";
const directories: string[] = [];
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "runx-cq07b-"));
  directories.push(base);
  return base;
}
afterEach(() => {
  for (const dir of directories.splice(0)) {
    try { chmodSync(dir, 0o700); } catch { /* safe fixture cleanup */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
function response() {
  return { status: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
}
function reader(dir: string, role: "viewer" | "operator" | "admin" = "viewer"): OperationsReadPorts {
  return {
    requireViewer: () => ({ user: {role, tenant:"default", username:"tester"} } as never),
    reportsDir: () => dir,
    page: (_auth: unknown, _title: string, _active: string, html: string) => html,
  } as unknown as OperationsReadPorts;
}

describe("CQ07B bounded async report inspection", () => {
  it.skipIf(!isLinux)("preserves valid reports and readable viewer policy with escaped/redacted output", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "report.json"), JSON.stringify({
      verification: "PASS",
      details: { "token=abc123456789": "password=secret987654321",
        authorization: "Bearer abc123456789",
        uri: "https://user:pass@example.com/?api_key=secret987654321",
        nested: { count: 2 } },
    }));
    const listed = await listLocalReports(dir);
    expect(listed.state).toBe("complete");
    expect(listed.reports).toEqual([{ name:"report.json",summary:"PASS" }]);
    const detail = await readLocalReport(dir,"report.json");
    expect(detail.state).toBe("complete");
    expect(detail.content).toContain("PASS");
    for (const secret of ["abc123456789","secret987654321","user:pass","token=abc123456789"]) {
      expect(detail.content).not.toContain(secret);
    }
    const reply = response();
    await createReadReportsHandler(reader(dir,"viewer"))({} as never,reply as never);
    expect(String(reply.send.mock.calls[0]?.[0])).toContain("report.json");
    const reportReply = response();
    await createReadReportFileHandler(reader(dir,"operator"))({params:{file:"report.json"}} as never,reportReply as never);
    expect(reportReply.type).toHaveBeenCalledWith("text/html");
    expect(String(reportReply.send.mock.calls[0]?.[0])).toContain("PASS");
  });

  it.skipIf(!isLinux)("missing root never appears as empty valid list; nonexistent file stays 404", async () => {
    const dir = fixture();
    const missing = join(dir,"nonexistent");
    const listed = await listLocalReports(missing);
    expect(listed).toMatchObject({ state:"unavailable", reports:[], reason:expect.any(String) });
    const listReply = response();
    await createReadReportsHandler(reader(missing))({} as never,listReply as never);
    expect(String(listReply.send.mock.calls[0]?.[0])).toContain("不可用（未知）");
    expect(String(listReply.send.mock.calls[0]?.[0])).not.toContain("暂无报告");
    expect((await readLocalReport(dir,"none.json")).state).toBe("not_found");
    const detailReply = response();
    await createReadReportFileHandler(reader(dir))({params:{file:"none.json"}} as never,detailReply as never);
    expect(detailReply.status).toHaveBeenCalledWith(404);
    expect(String(detailReply.send.mock.calls[0]?.[0])).toContain("报告不存在");
  });

  it.skipIf(!isLinux)("invalid JSON and excessive size cannot expose raw text or silently become healthy", async () => {
    const dir = fixture();
    writeFileSync(join(dir,"bad.json"), '{"verification":"Bearer abc123456789"');
    expect((await listLocalReports(dir)).state).toBe("truncated");
    expect((await readLocalReport(dir,"bad.json")).state).toBe("invalid");
    const detailReply=response();
    await createReadReportFileHandler(reader(dir))({params:{file:"bad.json"}} as never,detailReply as never);
    expect(detailReply.status).toHaveBeenCalledWith(422);
    expect(String(detailReply.send.mock.calls[0]?.[0])).not.toContain("abc123456789");

    writeFileSync(join(dir,"big.json"), JSON.stringify({payload:"x".repeat(4096)}));
    const oversized = await readLocalReport(dir,"big.json",{maxFileBytes:100});
    expect(oversized.state).toBe("too_large");
    expect(oversized.content).toBeNull();
    expect((await listLocalReports(dir,{maxFileBytes:100})).state).toBe("truncated");
  });

  it.skipIf(!isLinux)("refuses quadratic redact inputs promptly, without publishing raw credentials", async () => {
    const dir = fixture();
    const longToken = "a".repeat(64_000) + "token=abc123456789";
    writeFileSync(join(dir, "long.json"), JSON.stringify({ verification: "PASS", body: longToken }));
    const started = Date.now();
    const detail = await readLocalReport(dir, "long.json", { deadlineMs: 800 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(detail).toMatchObject({ state: "too_large", content: null });
    expect(JSON.stringify(detail)).not.toContain("abc123456789");
    const listed = await listLocalReports(dir, { deadlineMs: 800 });
    expect(listed.state).toBe("truncated");
    expect(JSON.stringify(listed)).not.toContain("abc123456789");
    const reply = response();
    await createReadReportFileHandler(reader(dir))({params:{file:"long.json"}} as never, reply as never);
    expect(reply.status).toHaveBeenCalledWith(413);
    expect(String(reply.send.mock.calls[0]?.[0])).not.toContain(longToken);
  });

  it.skipIf(!isLinux)("bounds nested report shape, long keys and structured summary values", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "key.json"), JSON.stringify({ ["k".repeat(2048)]: "Bearer abc123456789" }));
    expect((await readLocalReport(dir, "key.json")).state).toBe("too_large");
    writeFileSync(join(dir, "structured.json"), JSON.stringify({
      verification: ["safe", "array"], details: { authorization: "secret12345678" },
    }));
    const detail = await readLocalReport(dir, "structured.json");
    expect(detail.state).toBe("complete");
    expect(detail.content).not.toContain("secret12345678");
    const list = await listLocalReports(dir, { deadlineMs: 5_000 });
    expect(list.state).toBe("truncated");
    // A known-complete directory containing only a structured summary does not
    // flatten and reprocess arrays as a new arbitrary-length regexp input.
    const onlyStructured = fixture();
    writeFileSync(join(onlyStructured, "structured.json"), JSON.stringify({
      verification: Array.from({length: 200}, (_, i) => "safe" + i),
    }));
    const safeList = await listLocalReports(onlyStructured, { deadlineMs: 5_000 });
    expect(safeList.state).toBe("complete");
    expect(safeList.reports[0]?.summary).toBe("");
  });

  it.skipIf(!isLinux)("symlinks cannot escape pinned report root", async () => {
    const dir = fixture(), outside = fixture();
    writeFileSync(join(outside,"outside.json"), '{"verification":"EXTERNAL_SECRET"}');
    symlinkSync(join(outside,"outside.json"),join(dir,"linked.json"));
    const listed = await listLocalReports(dir);
    expect(listed.state).toBe("truncated");
    expect(JSON.stringify(listed)).not.toContain("EXTERNAL_SECRET");
    const detail = await readLocalReport(dir,"linked.json");
    expect(detail.state).toBe("unavailable");
    expect(detail.content).toBeNull();
  });

  it.skipIf(!isLinux)("rejects FIFO report opens without waiting for a writer", async () => {
    const dir = fixture();
    const fifo = join(dir, "untrusted.json");
    const created = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    expect(created.status, created.stderr || "mkfifo failed").toBe(0);
    const started = Date.now();
    const detail = await readLocalReport(dir, "untrusted.json", { deadlineMs: 250 });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(detail.state).toBe("unavailable");
    expect(detail.content).toBeNull();
    const listed = await listLocalReports(dir, { deadlineMs: 250 });
    expect(listed.state).toBe("truncated");
    expect(listed.reports).toEqual([]);
  });

  it.skipIf(!isLinux)("enforces finite entry budget and marks partial list explicitly", async () => {
    const dir=fixture();
    for(let i=0;i<40;i++) writeFileSync(join(dir,"report-"+String(i)+".json"),JSON.stringify({verification:"PASS"}));
    const listed = await listLocalReports(dir,{maxEntries:5,deadlineMs:10_000});
    expect(listed.state).toBe("truncated");
    expect(listed.examined).toBe(5);
    expect(listed.reports.length).toBeLessThanOrEqual(5);
    const complete=await listLocalReports(dir,{maxEntries:100,deadlineMs:10_000});
    expect(complete.state).toBe("complete");
    expect(complete.reports).toHaveLength(40);
  });

  it.skipIf(!isLinux)("rejects path traversal and secret-bearing filenames", async () => {
    const dir = fixture();
    for (const name of ["../outside.json","/etc/passwd","nested/bad.json","token=abc123456789.json","a\\b.json"]) {
      const result = await readLocalReport(dir,name);
      expect(result.state).toBe("not_found");
      expect(result.content).toBeNull();
    }
    writeFileSync(join(dir,"token=abc123456789.json"),"{}");
    const listed=await listLocalReports(dir);
    expect(listed.state).toBe("truncated");
    expect(JSON.stringify(listed)).not.toContain("abc123456789");
  });

  it.skipIf(!isLinux)("refuses alphabetic credential filenames before reports list and detail output", async () => {
    const dir = fixture();
    const names = ["token=helloworld.json", "secret=alphabetic.json", "api_key=onlyletters.json"];
    for (const name of names) {
      writeFileSync(join(dir, name), JSON.stringify({ verification: "PASS" }));
      expect(await readLocalReport(dir, name)).toMatchObject({ state: "not_found", content: null });
      const detailReply = response();
      await createReadReportFileHandler(reader(dir))({params: {file: name}} as never, detailReply as never);
      expect(detailReply.status).toHaveBeenCalledWith(404);
      expect(String(detailReply.send.mock.calls[0]?.[0])).not.toContain(name);
    }
    const list = await listLocalReports(dir);
    expect(list.state).toBe("truncated");
    expect(list.reports).toEqual([]);
    const listReply = response();
    await createReadReportsHandler(reader(dir))({} as never, listReply as never);
    const html = String(listReply.send.mock.calls[0]?.[0]);
    for (const name of names) {
      expect(JSON.stringify(list)).not.toContain(name);
      expect(html).not.toContain(name);
      expect(html).not.toContain(encodeURIComponent(name));
    }
    expect(html).toContain("不代表全部报告");
  });

  it.skipIf(!isLinux)("redacts AWS access-key and auth fields missed by generic CQ06A keys", async () => {
    const dir = fixture();
    const sensitive = {
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      access_key_id: "ONLYALPHABETICVALUE",
      auth: "ANOTHERALPHABETICVALUE",
      nested: { "auth=helloworld": "EXTRAKEYVALUE" },
    };
    writeFileSync(join(dir, "inspection.json"), JSON.stringify({
      verification: "PASS", details: sensitive, description: "safe diagnostic prose",
    }));
    const result = await readLocalReport(dir, "inspection.json");
    expect(result.state).toBe("complete");
    expect(result.content).not.toContain("safe diagnostic prose");
    expect(result.content).toContain("[REDACTED]");
    for (const secret of [...Object.values(sensitive).filter((x): x is string => typeof x === "string"), "EXTRAKEYVALUE", "auth=helloworld"]) {
      expect(result.content).not.toContain(secret);
    }
    const detailReply = response();
    await createReadReportFileHandler(reader(dir))({params:{file:"inspection.json"}} as never, detailReply as never);
    const html = String(detailReply.send.mock.calls[0]?.[0]);
    expect(detailReply.type).toHaveBeenCalledWith("text/html");
    for (const secret of ["AKIAIOSFODNN7EXAMPLE", "ONLYALPHABETICVALUE", "ANOTHERALPHABETICVALUE", "EXTRAKEYVALUE", "auth=helloworld"]) {
      expect(html).not.toContain(secret);
    }
    const list = await listLocalReports(dir);
    expect(list).toMatchObject({state:"complete",reports:[{name:"inspection.json",summary:"PASS"}]});
  });

  it.skipIf(!isLinux)("rejects alphabetic sid and bearer report filenames before list and detail rendering", async () => {
    const dir = fixture();
    const names = ["sid=onlyletters.json", "bearer=onlyletters.json", "session_id=onlyletters.json"];
    for (const name of names) {
      writeFileSync(join(dir, name), JSON.stringify({ verification: "PASS" }));
      expect(await readLocalReport(dir, name)).toMatchObject({state:"not_found",content:null});
      const reply = response();
      await createReadReportFileHandler(reader(dir))({params:{file:name}} as never,reply as never);
      expect(reply.status).toHaveBeenCalledWith(404);
      expect(JSON.stringify(reply.send.mock.calls)).not.toContain(name);
    }
    const list = await listLocalReports(dir);
    expect(list.state).toBe("truncated");
    expect(list.reports).toEqual([]);
    const reply = response();
    await createReadReportsHandler(reader(dir))({} as never,reply as never);
    const html = String(reply.send.mock.calls[0]?.[0]);
    expect(html).toContain("不代表全部报告");
    for (const name of names) {
      expect(JSON.stringify(list)).not.toContain(name);
      expect(html).not.toContain(name);
      expect(html).not.toContain(encodeURIComponent(name));
    }
  });

  it.skipIf(!isLinux)("redacts alphabetic sid bearer and free-text auth pairs in reports and routes", async () => {
    const dir = fixture();
    writeFileSync(join(dir,"inspection.json"),JSON.stringify({
      verification:"PASS",
      fields:{ sid:"ONLYALPHABETICVALUE", bearer:"ALPHABETICBEARER",
        session_id:"ANOTHERPLAINVALUE" },
      description:"safe diagnostic prose",
      info:"auth=AUTHONLYLETTERS; sid=SIDONLYLETTERS bearer=BEARERONLYLETTERS",
      url:"https://example.invalid/?sid=URLONLYLETTERS",
    }));
    const detail = await readLocalReport(dir,"inspection.json");
    expect(detail.state).toBe("complete");
    expect(detail.content).not.toContain("safe diagnostic prose");
    expect(detail.content).toContain("[REDACTED]");
    const responseBody = response();
    await createReadReportFileHandler(reader(dir))({params:{file:"inspection.json"}} as never,responseBody as never);
    expect(responseBody.type).toHaveBeenCalledWith("text/html");
    const html = String(responseBody.send.mock.calls[0]?.[0]);
    const secrets = ["ONLYALPHABETICVALUE","ALPHABETICBEARER","ANOTHERPLAINVALUE",
      "AUTHONLYLETTERS","SIDONLYLETTERS","BEARERONLYLETTERS","URLONLYLETTERS"];
    for (const secret of secrets) {
      expect(detail.content).not.toContain(secret);
      expect(html).not.toContain(secret);
    }
    const list = await listLocalReports(dir);
    expect(list).toMatchObject({state:"complete",reports:[{name:"inspection.json",summary:"PASS"}]});
  });

  it.skipIf(!isLinux)("refuses quoted and escaped credential labels in report free text", async () => {
    const dir = fixture();
    writeFileSync(join(dir,"inspection.json"),JSON.stringify({
      verification:"PASS",
      description:"safe diagnostic prose",
      notes: [
        'auth="ALPHABETICONLY"',
        "sid='OTHERALPHABETICONLY'",
        'Bearer: "BEARERONLY"',
        'auth = \"ESCAPEDVALUE\"',
        "password = [SECRETBRACKET]",
        "auth:\nMULTILINEONLY",
        "status unchanged",
      ],
    }));
    const detail=await readLocalReport(dir,"inspection.json");
    expect(detail.state).toBe("complete");
    expect(detail.content).not.toContain("safe diagnostic prose");
    expect(detail.content).not.toContain("status unchanged");
    const responseBody=response();
    await createReadReportFileHandler(reader(dir))({params:{file:"inspection.json"}} as never,responseBody as never);
    const html=String(responseBody.send.mock.calls[0]?.[0]);
    for(const value of ["ALPHABETICONLY","OTHERALPHABETICONLY","BEARERONLY","ESCAPEDVALUE","SECRETBRACKET","MULTILINEONLY"]){
      expect(detail.content).not.toContain(value);
      expect(html).not.toContain(value);
    }
    expect(detail.content).toContain("[REDACTED]");
    const list=await listLocalReports(dir);
    expect(list).toMatchObject({state:"complete",reports:[{name:"inspection.json",summary:"PASS"}]});
  });

  it.skipIf(!isLinux)("projects only safe status/count fields and refuses dotted credential names", async () => {
    const dir = fixture();
    for (const name of [
      "api.key=ONLYLETTERS.json", "access.key.id=LETTERS.json",
      "session.id=LETTERS.json", "audit.events.json",
    ]) {
      writeFileSync(join(dir, name), JSON.stringify({verification:"PASS"}));
      expect(await readLocalReport(dir, name)).toMatchObject({state:"not_found",content:null});
      const blocked = response();
      await createReadReportFileHandler(reader(dir))({params:{file:name}} as never,blocked as never);
      expect(blocked.status).toHaveBeenCalledWith(404);
      expect(JSON.stringify(blocked.send.mock.calls)).not.toContain(name);
    }
    const unsafe = await listLocalReports(dir);
    expect(unsafe.state).toBe("truncated");
    expect(JSON.stringify(unsafe)).not.toContain("ONLYLETTERS");
    const listing=response();
    await createReadReportsHandler(reader(dir))({} as never,listing as never);
    expect(String(listing.send.mock.calls[0]?.[0])).not.toContain("access.key");
    const valid = fixture();
    writeFileSync(join(valid, "inspection.json"), JSON.stringify({
      verification:"PASS", RESULT:"FAIL", count:2,
      description:"ENTIRELYUNLABELEDSECRET",
      details: {
        nested:{count:3, "api.key":"DOTTEDSTRUCTUREDSECRET"},
        fields:{"access.key.id":"DOTTEDFIELDSECRET"},
        notes:["safe diagnostic prose", "auth=\"QUOTEDSECRET\""],
      },
      "session.id":"SECRETINKEY", mystery:"UNLABELEDSECRET",
    }));
    const detail=await readLocalReport(valid,"inspection.json");
    expect(detail.state).toBe("complete");
    const body=detail.content ?? "";
    expect(body).toContain('"verification": "PASS"');
    expect(body).toContain('"RESULT": "FAIL"');
    expect(body).toContain('"count": 3');
    for (const secret of [
      "ENTIRELYUNLABELEDSECRET", "DOTTEDSTRUCTUREDSECRET", "DOTTEDFIELDSECRET",
      "QUOTEDSECRET", "SECRETINKEY", "UNLABELEDSECRET",
      "session.id", "api.key", "access.key.id", "mystery", "safe diagnostic prose",
    ]) expect(body).not.toContain(secret);
    expect(body).toContain("[REDACTED]");
    const detailReply=response();
    await createReadReportFileHandler(reader(valid))({params:{file:"inspection.json"}} as never,detailReply as never);
    const html=String(detailReply.send.mock.calls[0]?.[0]);
    expect(detailReply.type).toHaveBeenCalledWith("text/html");
    expect(html).not.toContain("ENTIRELYUNLABELEDSECRET");
    expect(html).not.toContain("DOTTEDFIELDSECRET");
    const goodList=await listLocalReports(valid);
    expect(goodList).toMatchObject({state:"complete",reports:[{name:"inspection.json",summary:"PASS"}]});
  });

  it.skipIf(!isLinux || process.getuid?.() === 0)("EACCES is unavailable, not empty-success", async () => {
    const dir = fixture();
    chmodSync(dir, 0o000);
    const result=await listLocalReports(dir);
    expect(result.state).toBe("unavailable");
  });

  it("returns before reportsDir / any IO when viewer authorization rejects", async () => {
    const reportsDir=vi.fn(() => {throw new Error("unauthorized local IO");});
    const ports={
      requireViewer: () => undefined,
      reportsDir,
    } as unknown as OperationsReadPorts;
    const listReply=response(),detailReply=response();
    await createReadReportsHandler(ports)({} as never,listReply as never);
    await createReadReportFileHandler(ports)({params:{file:"report.json"}} as never,detailReply as never);
    expect(reportsDir).not.toHaveBeenCalled();
    expect(listReply.send).not.toHaveBeenCalled();
    expect(detailReply.send).not.toHaveBeenCalled();
  });
});
