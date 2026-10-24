/** CQ03B direct primitive decoder and error-constructor regression oracles. */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import {
  str, strOrNull, num, numOrNull, bool, json, jsonOrNull, asString,
  asNullableString, parseJson, rowToJob, rowToOperation, rowToRevision,
} from "../src/store/row-codecs.ts";
import { RuntimeRevisionStoreError } from "../src/store/errors.ts";
import { RuntimeRevisionStoreError as LegacyError } from "../src/store/sqlite.ts";

describe("CQ03B basic row decoder semantics", () => {
  it("preserves strict strings, nullish and Error identity", () => {
    expect(str({x:"ok"},"x")).toBe("ok");
    expect(strOrNull({x:null},"x")).toBeNull();
    expect(strOrNull({},"x")).toBeNull();
    expect(() => str({x:12},"x")).toThrowError(EcfError);
    expect(() => strOrNull({x:12},"x")).toThrowError(EcfError);
    try { str({},"required"); expect.unreachable(); } catch (e) {
      expect((e as Error).message).toContain("column required is not a string");
    }
  });
  it("preserves numeric bigint coercion, null and boolean interpretation", () => {
    expect(num({x:3n},"x")).toBe(3);
    expect(numOrNull({x:7n},"x")).toBe(7);
    expect(numOrNull({x:null},"x")).toBeNull();
    expect(bool({x:0},"x")).toBe(false);
    expect(bool({x:2},"x")).toBe(true);
    expect(() => num({x:"12"},"x")).toThrowError(EcfError);
  });
  it("preserves JSON null/missing/malformed behavior", () => {
    expect(jsonOrNull({x:null},"x")).toBeNull();
    expect(jsonOrNull({},"x")).toBeNull();
    expect(json({x:'{"z":2}'},"x")).toEqual({z:2});
    expect(() => json({x:null},"x")).toThrowError(EcfError);
    expect(() => jsonOrNull({x:"{broken"},"x")).toThrowError(SyntaxError);
  });
  it("keeps Job mapper shape and field decode semantics", () => {
    const job = rowToJob({
      id:"job-1",spec_json:'{"tenant":"one"}',state:"QUEUED",attempt:0,
      lease_id:null,placement_id:null,cancel_requested:0,
      created_at:"t0",updated_at:"t0",queued_at:null,started_at:null,
      finished_at:null,result_json:null,last_error:null,not_before:null,
    });
    expect(job).toMatchObject({job_id:"job-1",state:"QUEUED",attempt:0,
      cancel_requested:false,lease_id:null,not_before:null});
    expect(job.spec).toEqual({tenant:"one"});
    expect(() => rowToJob({id:"job-1"})).toThrowError(EcfError);
  });
});

describe("CQ03B RT003 decoder error identity", () => {
  it("preserves singleton error across old facade, extracted codec and errors.ts", () => {
    expect(LegacyError).toBe(RuntimeRevisionStoreError);
    expect(asString({x:"ok"},"x")).toBe("ok");
    expect(asNullableString({},"x")).toBeNull();
    expect(() => asString({x:5},"x")).toThrowError(RuntimeRevisionStoreError);
    expect(() => asNullableString({x:5},"x")).toThrowError(LegacyError);
    expect(parseJson('{"ok":1}',"payload")).toEqual({ok:1});
    expect(() => parseJson("{","payload")).toThrowError(RuntimeRevisionStoreError);
    expect(() => parseJson(null,"payload")).toThrowError(RuntimeRevisionStoreError);
  });
  it("keeps operation/revision malformed durable record fail-closed", () => {
    expect(() => rowToOperation({operation_id:12})).toThrowError(RuntimeRevisionStoreError);
    expect(() => rowToRevision({record_json:null})).toThrowError(RuntimeRevisionStoreError);
  });
});
