import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Mock } from "vitest";
import { EcfError } from "@ecf/contracts";
import type {
  OssClientLike,
  OssClientOptions,
  OssListV2Result,
  OssBackendConfig,
} from "../src/oss.ts";
import { MAX_SIGNED_URL_TTL_SECONDS, OssBackend, buildOssClientOptions, buildOssEndpoint, normalizeOssRegion } from "../src/oss.ts";

// ---------------------------------------------------------------------------
// Mock client (no network — CONVENTIONS rule 7)
// ---------------------------------------------------------------------------

interface MockOssClient extends OssClientLike {
  put: Mock<OssClientLike["put"]>;
  get: Mock<OssClientLike["get"]>;
  head: Mock<OssClientLike["head"]>;
  delete: Mock<OssClientLike["delete"]>;
  listV2: Mock<OssClientLike["listV2"]>;
  signatureUrl: Mock<OssClientLike["signatureUrl"]>;
}

interface StoredObject {
  data: Buffer;
  sha256: string;
  mime?: string;
}

function notFoundError(): Error {
  const err = new Error("The specified key does not exist.") as Error & {
    name: string;
    code: string;
    status: number;
  };
  err.name = "NoSuchKeyError";
  err.code = "NoSuchKey";
  err.status = 404;
  return err;
}

function createMockOssClient(): MockOssClient {
  const store = new Map<string, StoredObject>();
  return {
    put: vi.fn<OssClientLike["put"]>(async (name, data, options) => {
      const sha256 = createHash("sha256").update(data).digest("hex");
      // Assert we hand real Buffers + sha meta to ali-oss, like the real put.
      store.set(name, { data: Buffer.from(data), sha256, mime: options?.mime });
      return {
        name,
        url: `https://ecf-test.oss-cn-hangzhou.aliyuncs.com/${name}`,
        res: { status: 200, headers: { etag: '"68CE3C10-5B4A"' } },
      };
    }),
    get: vi.fn<OssClientLike["get"]>(async (name) => {
      const entry = store.get(name);
      if (entry === undefined) throw notFoundError();
      return { content: entry.data, res: { status: 200, headers: {} } };
    }),
    head: vi.fn<OssClientLike["head"]>(async (name) => {
      const entry = store.get(name);
      if (entry === undefined) throw notFoundError();
      const headers: Record<string, string> = {
        "content-length": String(entry.data.byteLength),
        etag: '"68CE3C10-5B4A"',
        "last-modified": "Sat, 20 Sep 2026 10:00:00 GMT",
      };
      if (entry.mime !== undefined) headers["content-type"] = entry.mime;
      return { status: 200, meta: { sha256: entry.sha256 }, res: { status: 200, headers } };
    }),
    delete: vi.fn<OssClientLike["delete"]>(async (name) => {
      store.delete(name);
      return { res: { status: 204, headers: {} } };
    }),
    listV2: vi.fn<OssClientLike["listV2"]>(async (query) => {
      const prefix = query.prefix ?? "";
      const objects = [...store.keys()]
        .filter((name) => name.startsWith(prefix))
        .map((name) => ({ name, size: store.get(name)?.data.byteLength ?? 0 }));
      return { objects, isTruncated: false, nextContinuationToken: null } satisfies OssListV2Result;
    }),
    signatureUrl: vi.fn<OssClientLike["signatureUrl"]>((name, options) => {
      return `https://signed.example/${name}?expires=${options?.expires ?? ""}&method=${options?.method ?? ""}`;
    }),
  };
}

function makeBackend(client: OssClientLike, overrides?: Partial<OssBackendConfig>): OssBackend {
  return new OssBackend({
    bucket: "ecf-test",
    region: "cn-hangzhou",
    credentials: { accessKeyId: "ak-test", accessKeySecret: "sk-test" },
    clientFactory: () => client,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Endpoint selection (§10.3 internal first)
// ---------------------------------------------------------------------------

describe("oss endpoint selection (§10.3)", () => {
  it("builds internal endpoints as oss-<region>-internal.aliyuncs.com", () => {
    expect(buildOssEndpoint("cn-hangzhou", { internal: true })).toBe(
      "http://oss-cn-hangzhou-internal.aliyuncs.com",
    );
    expect(buildOssEndpoint("cn-hangzhou", { internal: true, secure: true })).toBe(
      "https://oss-cn-hangzhou-internal.aliyuncs.com",
    );
  });

  it("builds public endpoints as https oss-<region>.aliyuncs.com", () => {
    expect(buildOssEndpoint("cn-hangzhou")).toBe("https://oss-cn-hangzhou.aliyuncs.com");
    expect(buildOssEndpoint("cn-hangzhou", { internal: false })).toBe(
      "https://oss-cn-hangzhou.aliyuncs.com",
    );
  });

  it("does not double-prefix already-prefixed regions", () => {
    expect(normalizeOssRegion("oss-cn-beijing")).toBe("oss-cn-beijing");
    expect(buildOssEndpoint("oss-cn-beijing", { internal: true })).toBe(
      "http://oss-cn-beijing-internal.aliyuncs.com",
    );
  });

  it("passes endpoint/bucket/stsToken through buildOssClientOptions", () => {
    const options = buildOssClientOptions({
      bucket: "ecf-prod",
      region: "cn-shanghai",
      internal: true,
      credentials: { accessKeyId: "ak", accessKeySecret: "sk", stsToken: "sts-token" },
    });
    expect(options).toMatchObject({
      bucket: "ecf-prod",
      endpoint: "http://oss-cn-shanghai-internal.aliyuncs.com",
      region: "oss-cn-shanghai",
      internal: true,
      accessKeyId: "ak",
      accessKeySecret: "sk",
      stsToken: "sts-token",
    });
  });

  it("lets an explicit endpoint win over region/internal derivation", () => {
    const options = buildOssClientOptions({
      bucket: "b",
      region: "cn-hangzhou",
      internal: true,
      endpoint: "https://oss-proxy.ecf.internal",
      credentials: { accessKeyId: "ak", accessKeySecret: "sk" },
    });
    expect(options.endpoint).toBe("https://oss-proxy.ecf.internal");
  });

  it("hands those options to the injected client factory", () => {
    let captured: OssClientOptions | undefined;
    const client = createMockOssClient();
    makeBackend(client, {
      internal: true,
      credentials: { accessKeyId: "ak", accessKeySecret: "sk", securityToken: "tok" },
      clientFactory: (opts) => {
        captured = opts;
        return client;
      },
    });
    expect(captured?.endpoint).toBe("http://oss-cn-hangzhou-internal.aliyuncs.com");
    expect(captured?.stsToken).toBe("tok");
    expect(captured?.bucket).toBe("ecf-test");
  });

  it("rejects invalid configs", () => {
    expect(
      () =>
        new OssBackend({
          bucket: "",
          region: "cn-hangzhou",
          credentials: { accessKeyId: "ak", accessKeySecret: "sk" },
          clientFactory: () => createMockOssClient(),
        }),
    ).toThrow(EcfError);
    expect(
      () =>
        new OssBackend({
          bucket: "b",
          credentials: { accessKeyId: "ak", accessKeySecret: "sk" },
          clientFactory: () => createMockOssClient(),
        }),
    ).toThrow(/region or an explicit endpoint/);
    expect(
      () =>
        new OssBackend({
          bucket: "b",
          region: "cn-hangzhou",
          credentials: { accessKeyId: "", accessKeySecret: "sk" },
          clientFactory: () => createMockOssClient(),
        }),
    ).toThrow(/accessKeyId/);
  });
});

// ---------------------------------------------------------------------------
// Object operations mapping
// ---------------------------------------------------------------------------

describe("OssBackend object operations", () => {
  it("maps put to client.put(buffer, mime + sha256 meta) and returns meta", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    const bytes = Buffer.from("artifact-bytes", "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const meta = await backend.put("jobs/j1/artifacts/out.bin", bytes, "application/octet-stream");
    expect(client.put).toHaveBeenCalledWith("jobs/j1/artifacts/out.bin", expect.any(Buffer), {
      mime: "application/octet-stream",
      meta: { sha256 },
    });
    expect(meta.size_bytes).toBe(bytes.byteLength);
    expect(meta.sha256).toBe(sha256);
    expect(meta.etag).toBe("68CE3C10-5B4A"); // quotes stripped
    expect(meta.content_type).toBe("application/octet-stream");
    expect(typeof meta.last_modified).toBe("string");
  });

  it("collects AsyncIterable input before upload", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    async function* chunks(): AsyncIterable<Uint8Array> {
      yield Buffer.from("ab");
      yield Buffer.from("cd");
    }
    const meta = await backend.put("k", chunks());
    expect(meta.size_bytes).toBe(4);
    expect(meta.sha256).toBe(createHash("sha256").update(Buffer.from("abcd")).digest("hex"));
  });

  it("gets bytes; NoSuchKey resolves to undefined", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await backend.put("a/b.txt", Buffer.from("data"));
    const got = await backend.getBytes("a/b.txt");
    expect(Buffer.from(got as Uint8Array).toString("utf8")).toBe("data");

    expect(await backend.getBytes("missing/key")).toBeUndefined();
    expect(client.get).toHaveBeenLastCalledWith("missing/key");
  });

  it("maps head results, including x-oss-meta sha256; missing -> undefined", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    const bytes = Buffer.from("head-me");
    await backend.put("h.txt", bytes, "text/plain");

    const head = await backend.head("h.txt");
    expect(head).toEqual({
      size_bytes: bytes.byteLength,
      etag: "68CE3C10-5B4A",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      last_modified: "Sat, 20 Sep 2026 10:00:00 GMT",
      content_type: "text/plain",
    });
    expect(await backend.head("missing")).toBeUndefined();
  });

  it("deletes via client.delete and swallows NoSuchKey", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await backend.put("d.txt", Buffer.from("x"));
    await backend.delete("d.txt");
    expect(client.delete).toHaveBeenCalledWith("d.txt");
    expect(await backend.getBytes("d.txt")).toBeUndefined();

    client.delete.mockRejectedValueOnce(notFoundError());
    await expect(backend.delete("never-existed")).resolves.toBeUndefined();
  });

  it("lists objects by prefix through listV2", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await backend.put("jobs/j1/artifacts/a", Buffer.from("a"));
    await backend.put("jobs/j1/logs/l", Buffer.from("l"));
    await backend.put("jobs/j2/artifacts/b", Buffer.from("b"));
    expect(await backend.list("jobs/j1/artifacts/")).toEqual(["jobs/j1/artifacts/a"]);
    expect((await backend.list("jobs/")).length).toBe(3);
    expect(client.listV2).toHaveBeenCalledWith({ prefix: "jobs/", "max-keys": 1000 });
  });

  it("follows listV2 pagination via continuation tokens", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    const page1: OssListV2Result = {
      objects: [{ name: "a/1" }, { name: "a/2" }],
      isTruncated: true,
      nextContinuationToken: "tok-page-2",
    };
    const page2: OssListV2Result = {
      objects: [{ name: "a/3" }],
      isTruncated: false,
      nextContinuationToken: null,
    };
    client.listV2.mockImplementationOnce(async () => page1).mockImplementationOnce(async () => page2);
    expect(await backend.list("a/")).toEqual(["a/1", "a/2", "a/3"]);
    expect(client.listV2).toHaveBeenCalledTimes(2);
    expect(client.listV2.mock.calls[1]?.[0]).toMatchObject({
      prefix: "a/",
      "continuation-token": "tok-page-2",
    });
  });

  it("wraps provider errors into EcfError(provider_error) keeping the message", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    const denied = Object.assign(new Error("AccessDenied by bucket policy"), {
      name: "AccessDeniedError",
      code: "AccessDenied",
      status: 403,
    });
    client.get.mockRejectedValueOnce(denied);
    const err = await backend.getBytes("secret").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EcfError);
    expect((err as EcfError).code).toBe("provider_error");
    expect((err as EcfError).message).toContain("AccessDenied by bucket policy");
    expect((err as EcfError).details).toMatchObject({ code: "AccessDenied", status: 403 });

    client.listV2.mockRejectedValueOnce(Object.assign(new Error("RequestError: connect ETIMEDOUT"), { status: -1 }));
    await expect(backend.list("a/")).rejects.toMatchObject({ code: "provider_error" });
  });

  it("rejects unsafe keys before touching the client", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await expect(backend.put("../escape", Buffer.from("x"))).rejects.toMatchObject({
      code: "validation",
    });
    expect(client.put).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Signed urls (§16.3 short-lived access)
// ---------------------------------------------------------------------------

describe("OssBackend.getSignedUrl", () => {
  it("signs read mode as GET with expires seconds", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    const url = await backend.getSignedUrl("jobs/j1/artifacts/out.bin", 600, "read");
    expect(client.signatureUrl).toHaveBeenCalledWith("jobs/j1/artifacts/out.bin", {
      expires: 600,
      method: "GET",
    });
    expect(url).toContain("expires=600");
    expect(url).toContain("method=GET");
  });

  it("signs write mode as PUT with expires seconds", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    const url = await backend.getSignedUrl("uploads/in.bin", 120, "write");
    expect(client.signatureUrl).toHaveBeenCalledWith("uploads/in.bin", { expires: 120, method: "PUT" });
    expect(url).toContain("method=PUT");
  });

  it("validates ttl", async () => {
    const backend = makeBackend(createMockOssClient());
    await expect(backend.getSignedUrl("k", 0, "read")).rejects.toMatchObject({ code: "validation" });
    await expect(backend.getSignedUrl("k", -5, "read")).rejects.toMatchObject({ code: "validation" });
    await expect(backend.getSignedUrl("k", 1.5, "read")).rejects.toMatchObject({ code: "validation" });
  });

  it("wraps signatureUrl failures", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    client.signatureUrl.mockImplementationOnce(() => {
      throw new Error("can not get the object URL when endpoint is IP");
    });
    await expect(backend.getSignedUrl("k", 60, "read")).rejects.toMatchObject({
      code: "provider_error",
    });
  });
});

describe("OssBackend signed URL bounds (T06 F-G03)", () => {
  it("rejects ttl above the explicit maximum with a typed error, in both read and write modes", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await expect(backend.getSignedUrl("k", MAX_SIGNED_URL_TTL_SECONDS + 1, "read")).rejects.toMatchObject({
      code: "validation",
    });
    await expect(backend.getSignedUrl("k", Number.MAX_SAFE_INTEGER, "write")).rejects.toMatchObject({
      code: "validation",
    });
    // Rejected before the provider client is ever asked to sign.
    expect(client.signatureUrl).not.toHaveBeenCalled();
  });

  it("accepts the boundary ttl exactly at the maximum", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await backend.getSignedUrl("k", MAX_SIGNED_URL_TTL_SECONDS, "read");
    expect(client.signatureUrl).toHaveBeenCalledWith("k", {
      expires: MAX_SIGNED_URL_TTL_SECONDS,
      method: "GET",
    });
  });

  it("rejects unknown storage modes at runtime before signing", async () => {
    const client = createMockOssClient();
    const backend = makeBackend(client);
    await expect(backend.getSignedUrl("k", 60, "delete" as never)).rejects.toMatchObject({
      code: "validation",
    });
    await expect(backend.getSignedUrl("k", 60, "" as never)).rejects.toMatchObject({
      code: "validation",
    });
    expect(client.signatureUrl).not.toHaveBeenCalled();
  });
});
