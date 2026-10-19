import { describe, expect, it } from "vitest";
import {
  createV06SquidGatewayRelayObserver,
  verifyV06SquidLiveReadback,
} from "../src/v06-squid-host-relay.ts";

const good = [
  "http_port 3128",
  "acl ecf_metadata dst 169.254.169.254/32",
  "http_access deny ecf_metadata",
  "acl npm_proxy dstdomain npm.internal.example",
  "http_access allow npm_proxy",
  "http_access deny all",
  "cache deny all",
].join("\n");
describe("N01 concrete Squid daemon readback policies", () => {
  it("accepts only the exact running ordered ACL, not a file or nominal config", () => {
    expect(verifyV06SquidLiveReadback(good, good)).toBe(true);
    expect(verifyV06SquidLiveReadback(good, good + "\nhttp_access allow all")).toBe(false);
    expect(verifyV06SquidLiveReadback(good, good.replace("deny all", "allow all"))).toBe(false);
    expect(verifyV06SquidLiveReadback(good, good.replace("deny ecf_metadata", "allow ecf_metadata"))).toBe(false);
    expect(verifyV06SquidLiveReadback(good, good.replace("npm.internal.example", "npm.origin.example"))).toBe(false);
    const movedDeny = [
      "http_port 3128", "acl ecf_metadata dst 169.254.169.254/32",
      "http_access allow npm_proxy", "http_access deny ecf_metadata",
      "http_access deny all", "cache deny all",
    ].join("\n");
    expect(verifyV06SquidLiveReadback(movedDeny, movedDeny)).toBe(false);
  });
  it("does not accept a manager HTTP status/header as policy readback", () => {
    expect(verifyV06SquidLiveReadback(good, "HTTP/1.1 200 OK\nContent-Type: text/plain\n\n" + good)).toBe(true);
    expect(verifyV06SquidLiveReadback(good, "HTTP/1.1 401 Unauthorized\n\n" + good)).toBe(false);
    expect(verifyV06SquidLiveReadback(good, "HTTP/1.1 200 OK\n" + good)).toBe(false);
  });
  it("rejects untrusted binary, broad allow-all or malformed privileged observer config", () => {
    const opts = {
      expectedEffectiveConfig: good,
      managerPort: 3128,
      declaredAuthorityId: "npm-gateway-01",
      endpointRef: "npm-relay:01",
      sourceIntegrityPolicy: "npm-integrity-01",
    };
    expect(() => createV06SquidGatewayRelayObserver({
      ...opts, squidclientBinary: "../../bin/squidclient",
    })).toThrow();
    expect(() => createV06SquidGatewayRelayObserver({
      ...opts, expectedEffectiveConfig: good + "\nhttp_access allow all",
    })).toThrow();
    expect(() => createV06SquidGatewayRelayObserver({
      ...opts, managerPort: 70000,
    })).toThrow();
  });
});
