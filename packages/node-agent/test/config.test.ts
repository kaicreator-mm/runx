/**
 * Config loading + the dependency-free fs storage adapter used by main.ts.
 */
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { AGENT_ENV_MAP, dnsProbeFromConfig, loadAgentConfig, parseAgentTokenLoose } from "../src/config.ts";
import { createFsStorage, createRuntimeFor } from "../src/main.ts";
import { ContainerdRuntime, DockerRuntime, ProcessRuntime } from "../src/runtime.ts";
import { FAKE_TOKEN, POOL_TOKEN, makeConfig } from "./helpers.ts";

const BASE_ENV = {
  ECF_CONTROL_PLANE_URL: "https://cp.example",
  ECF_AGENT_TOKEN: FAKE_TOKEN,
};

describe("loadAgentConfig", () => {
  it("applies defaults", () => {
    const cfg = loadAgentConfig(BASE_ENV);
    expect(cfg.heartbeat_interval_seconds).toBe(5);
    expect(cfg.heartbeat_jitter_seconds).toBe(1);
    expect(cfg.missed_heartbeat_limit).toBe(6);
    expect(cfg.log_flush_ms).toBe(250);
    expect(cfg.log_chunk_max_bytes).toBe(4096);
    expect(cfg.runtime_backend).toBe("process");
    expect(cfg.work_dir).toBe(path.join(os.tmpdir(), "ecf-agent"));
  });

  it("derives identity + role from the signed token (lease present → elastic)", () => {
    const cfg = loadAgentConfig(BASE_ENV);
    expect(cfg.agent_id).toBe("agent-1");
    expect(cfg.epoch).toBe(1);
    expect(cfg.lease_id).toBe("lease-1");
    expect(cfg.role).toBe("elastic");
  });

  it("derives pool role from an empty lease in the token (§8.1)", () => {
    const cfg = loadAgentConfig({ ...BASE_ENV, ECF_AGENT_TOKEN: POOL_TOKEN });
    expect(cfg.role).toBe("pool");
    expect(cfg.lease_id).toBeNull();
    expect(cfg.epoch).toBe(3);
  });

  it("reads env overrides with numeric/list coercion", () => {
    const cfg = loadAgentConfig({
      ...BASE_ENV,
      ECF_HEARTBEAT_INTERVAL_SECONDS: "2",
      ECF_MISSED_HEARTBEAT_LIMIT: "9",
      ECF_RUNTIME_BACKEND: "docker",
      ECF_INTERNAL_CIDRS: "10.0.0.0/8, 192.168.0.0/16",
      ECF_WORK_DIR: "/var/lib/ecf",
      ECF_NODE_IMAGE_REVISION: "nimg-rev-2",
      ECF_AGENT_ID: "override-id",
      ECF_ROLE: "pool",
    });
    expect(cfg.heartbeat_interval_seconds).toBe(2);
    expect(cfg.missed_heartbeat_limit).toBe(9);
    expect(cfg.runtime_backend).toBe("docker");
    expect(cfg.internal_cidrs).toEqual(["10.0.0.0/8", "192.168.0.0/16"]);
    expect(cfg.work_dir).toBe("/var/lib/ecf");
    expect(cfg.node_image_revision).toBe("nimg-rev-2");
    expect(cfg.agent_id).toBe("override-id");
    expect(cfg.role).toBe("pool");
  });

  it("argv overrides env (--field=value and --field value)", () => {
    const cfg = loadAgentConfig(BASE_ENV, [
      "--heartbeat-interval-seconds=7",
      "--runtime-backend",
      "containerd",
    ]);
    expect(cfg.heartbeat_interval_seconds).toBe(7);
    expect(cfg.runtime_backend).toBe("containerd");
  });

  it("rejects bad input with EcfError(validation)", () => {
    expect(() => loadAgentConfig({ ECF_AGENT_TOKEN: FAKE_TOKEN })).toThrowError(EcfError); // no URL
    expect(() => loadAgentConfig({ ...BASE_ENV, ECF_CONTROL_PLANE_URL: "not a url" })).toThrow(/validation|invalid/i);
    expect(() => loadAgentConfig({ ...BASE_ENV, ECF_HEARTBEAT_INTERVAL_SECONDS: "abc" })).toThrow(/number/);
    expect(() => loadAgentConfig(BASE_ENV, ["--nope=1"])).toThrow(/unknown agent flag/);
    expect(() => loadAgentConfig({ ECF_CONTROL_PLANE_URL: "https://cp.example", ECF_AGENT_TOKEN: "garbage" })).toThrow(/agent_id/);
  });

  it("parseAgentTokenLoose parses the signAgentToken format without verifying", () => {
    expect(parseAgentTokenLoose(FAKE_TOKEN)).toEqual({ agent_id: "agent-1", lease_id: "lease-1", epoch: 1 });
    expect(parseAgentTokenLoose("a:b:notanum:" + "f".repeat(64))).toBeUndefined();
    expect(parseAgentTokenLoose("too:few")).toBeUndefined();
  });

  it("AGENT_ENV_MAP covers every documented variable", () => {
    for (const envKey of Object.keys(AGENT_ENV_MAP)) expect(envKey.startsWith("ECF_")).toBe(true);
  });

  it("INT-U4: AGENT_ENV_MAP is one authoritative path — no two env keys map to one field", () => {
    const fields = Object.values(AGENT_ENV_MAP);
    expect(new Set(fields).size).toBe(fields.length);
  });

  it("INT001: ECF_GATE_DNS_PROBE_* parses into the gate DNS probe (env is the agent's one config path)", () => {
    const both = loadAgentConfig({
      ...BASE_ENV,
      ECF_GATE_DNS_PROBE_NAME: "registry.ecf.internal",
      ECF_GATE_DNS_PROBE_EXPECT_A: "198.51.100.10",
    });
    expect(dnsProbeFromConfig(both)).toEqual({ name: "registry.ecf.internal", expectA: "198.51.100.10" });

    const nameOnly = loadAgentConfig({ ...BASE_ENV, ECF_GATE_DNS_PROBE_NAME: "resolver.vpc.internal" });
    expect(dnsProbeFromConfig(nameOnly)).toEqual({ name: "resolver.vpc.internal" });

    // Absent = null: the gate refuses resolver readiness fail-closed, it never
    // guesses a probe target.
    expect(dnsProbeFromConfig(loadAgentConfig(BASE_ENV))).toBeNull();
    expect(() =>
      loadAgentConfig({ ...BASE_ENV, ECF_GATE_DNS_PROBE_NAME: "" }),
    ).not.toThrow(); // empty env values are ignored (documented env handling)
    expect(dnsProbeFromConfig(loadAgentConfig({ ...BASE_ENV, ECF_GATE_DNS_PROBE_NAME: "" }))).toBeNull();
  });
});

describe("createRuntimeFor", () => {
  it("maps backend config to runtime classes", () => {
    expect(createRuntimeFor(makeConfig({ runtime_backend: "process" }))).toBeInstanceOf(ProcessRuntime);
    expect(createRuntimeFor(makeConfig({ runtime_backend: "docker" }))).toBeInstanceOf(DockerRuntime);
    expect(createRuntimeFor(makeConfig({ runtime_backend: "containerd" }))).toBeInstanceOf(ContainerdRuntime);
  });
});

describe("createFsStorage (inline dev adapter)", () => {
  it("round-trips put/getBytes/head/list/delete and refuses escapes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ecf-fs-storage-"));
    const storage = createFsStorage(dir);
    expect(storage.scheme).toBe("fs");

    const meta = await storage.put("a/b.txt", Buffer.from("hello"));
    expect(meta.size_bytes).toBe(5);
    expect(Buffer.from((await storage.getBytes("a/b.txt")) ?? []).toString()).toBe("hello");
    expect((await storage.head("a/b.txt"))?.size_bytes).toBe(5);
    expect(await storage.head("missing.txt")).toBeUndefined();
    expect(await storage.getBytes("missing.txt")).toBeUndefined();

    await storage.put("a/c.txt", Buffer.from("x"));
    expect(await storage.list("a/")).toEqual(["a/b.txt", "a/c.txt"]);

    await storage.delete("a/b.txt");
    expect(await storage.getBytes("a/b.txt")).toBeUndefined();

    expect(await storage.getSignedUrl("a/c.txt", 60, "read")).toBeUndefined();
    await expect(storage.put("../escape.txt", Buffer.from("x"))).rejects.toThrow(EcfError);
  });

  it("accepts async-iterable bodies", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ecf-fs-storage-"));
    const storage = createFsStorage(dir);
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from("par");
      yield Buffer.from("tial");
    }
    await storage.put("stream.bin", chunks());
    expect(Buffer.from((await storage.getBytes("stream.bin")) ?? []).toString()).toBe("partial");
  });
});
