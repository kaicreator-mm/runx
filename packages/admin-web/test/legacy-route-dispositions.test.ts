import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LEGACY_ROUTE_DISPOSITIONS } from "../src/legacy-route-dispositions.js";

const oracleUrl = new URL("../../admin/test/route-inventory.test.ts", import.meta.url);
const oracleSource = readFileSync(oracleUrl, "utf8");
const oracleBlock = oracleSource.split("const EXPECTED_ROUTE_INVENTORY: string[] = [")[1]?.split("\n];")[0] ?? "";
const expectedRoutes = [...oracleBlock.matchAll(/^\s*"(GET|POST) ([^"]+)"/gm)]
  .map((match) => `${match[1]} ${match[2]}`);

describe("frozen legacy route dispositions", () => {
  it("classifies all 98 exact verb/path identities exactly once", () => {
    const actualRoutes = Object.keys(LEGACY_ROUTE_DISPOSITIONS);
    expect(actualRoutes).toHaveLength(98);
    expect([...actualRoutes].sort()).toEqual([...expectedRoutes].sort());

    const counts = {
      NEW_UI_SCREEN: 0,
      PRESERVED_PUBLIC_JSON_API: 0,
      COMPATIBILITY_API_WITH_SUNSET: 0,
      OWNER_APPROVED_RETIREMENT: 0,
    };
    for (const route of actualRoutes) {
      const entry = LEGACY_ROUTE_DISPOSITIONS[route as keyof typeof LEGACY_ROUTE_DISPOSITIONS];
      counts[entry.disposition] += 1;
      const [method, path] = route.split(" ", 2);
      if (entry.disposition === "NEW_UI_SCREEN") {
        expect(method).toBe("GET");
        expect(entry.target).toMatch(/^\//);
      } else if (entry.disposition === "PRESERVED_PUBLIC_JSON_API") {
        expect(path).toMatch(/^\/api\/v1\//);
        expect(entry.target).toBe(path);
      } else if (entry.disposition === "COMPATIBILITY_API_WITH_SUNSET") {
        expect(method).toBe("POST");
        expect(entry.target).toBe(path);
        expect(entry.sunset).toContain("EXPLICIT_OWNER_REVIEW");
      } else {
        expect(entry.ownerRecord).toBeTruthy();
      }
    }
    expect(counts).toEqual({
      NEW_UI_SCREEN: 33,
      PRESERVED_PUBLIC_JSON_API: 23,
      COMPATIBILITY_API_WITH_SUNSET: 42,
      OWNER_APPROVED_RETIREMENT: 0,
    });
  });
});
