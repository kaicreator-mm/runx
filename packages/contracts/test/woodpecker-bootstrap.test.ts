/**
 * Shared Woodpecker bootstrap env policy (F-E03 scope alignment, 6b09a62):
 * one reserved-key policy + portable env grammar + systemd escaping consumed
 * by BOTH @ecf/woodpecker and the control-plane mirror. Pure policy tests —
 * no imports from either consumer package (dependency direction).
 */
import { describe, expect, it } from "vitest";
import {
  PORTABLE_WOODPECKER_ENV_KEY_PATTERN,
  RESERVED_WOODPECKER_ENV_KEYS,
  SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN,
  escapeSystemdEnvFileValue,
  isReservedWoodpeckerEnvKey,
  isReservedWoodpeckerEnvKeyVariant,
  withoutReservedWoodpeckerEnv,
  woodpeckerEnvKeyProblem,
  woodpeckerEnvValueProblem,
} from "../src/index.ts";

describe("reserved woodpecker env key policy", () => {
  it("marks exactly the reserved keys as reserved", () => {
    expect(RESERVED_WOODPECKER_ENV_KEYS).toEqual([
      "WOODPECKER_AGENT_SECRET",
      "WOODPECKER_AGENT_TOKEN",
      "WOODPECKER_MAX_WORKFLOWS",
    ]);
    for (const key of RESERVED_WOODPECKER_ENV_KEYS) {
      expect(isReservedWoodpeckerEnvKey(key)).toBe(true);
      expect(isReservedWoodpeckerEnvKeyVariant(key)).toBe(true);
    }
    expect(isReservedWoodpeckerEnvKey("ECF_ALLOWLIST")).toBe(false);
    expect(isReservedWoodpeckerEnvKey("WOODPECKER_BACKEND")).toBe(false);
  });

  it("refuses reserved-key variants case-insensitively, not just exact names", () => {
    for (const variant of [
      "woodpecker_agent_secret",
      "Woodpecker_Agent_Token",
      "WOODPECKER_max_workflows",
      "woodpecker_MAX_WORKFLOWS",
    ]) {
      expect(isReservedWoodpeckerEnvKey(variant)).toBe(false); // not an EXACT reserved name
      expect(isReservedWoodpeckerEnvKeyVariant(variant)).toBe(true); // but a refused variant
    }
    expect(isReservedWoodpeckerEnvKeyVariant("WOODPECKER_BACKEND")).toBe(false);
  });

  it("withoutReservedWoodpeckerEnv drops reserved keys and variants, keeps portable keys", () => {
    const out = withoutReservedWoodpeckerEnv({
      WOODPECKER_AGENT_SECRET: "attacker",
      woodpecker_max_workflows: "99",
      WOODPECKER_BACKEND: "sqlite",
      ECF_ALLOWLIST: "ghcr.io",
    });
    expect(out).toEqual({ WOODPECKER_BACKEND: "sqlite", ECF_ALLOWLIST: "ghcr.io" });
  });
});

describe("portable env-key grammar", () => {
  it("accepts portable keys", () => {
    for (const key of ["ECF_ALLOWLIST", "WOODPECKER_LABELS", "_PRIVATE", "A1_B2", "x"]) {
      expect(PORTABLE_WOODPECKER_ENV_KEY_PATTERN.test(key), key).toBe(true);
      expect(woodpeckerEnvKeyProblem(key), key).toBeNull();
    }
  });

  it("rejects newline, KEY=... smuggling, shell metacharacters, whitespace and quotes in keys", () => {
    const badKeys = [
      "ECF_ALLOWLIST=ghcr.io",
      "ECF_ALLOW\nLIST",
      "ECF_ALLOWLIST\n",
      "with space",
      "semi;colon",
      "pipe|cmd",
      "dollar$var",
      "back`tick",
      "sub$(whoami)",
      'quote"key',
      "single'quote",
      "back\\slash",
      "-leading-dash",
      "1leading-digit",
      "",
    ];
    for (const key of badKeys) {
      const problem = woodpeckerEnvKeyProblem(key);
      expect(problem, JSON.stringify(key)).not.toBeNull();
      expect(problem, JSON.stringify(key)).toMatch(/portable env-key grammar/);
    }
  });
});

describe("env value grammar: only line/header-injecting control characters are refused", () => {
  it("refuses CR/LF/NUL/VT/FF/ESC/DEL and the rest of C0 (newline + KEY=VALUE smuggling)", () => {
    const badValues = [
      "benign\nWOODPECKER_MAX_WORKFLOWS=8",
      'x"\nWOODPECKER_AGENT_SECRET=evil',
      "line1\r\ninjected=1",
      "line1\rinjected=1",
      "null\0byte",
      "vert\u000Btab",
      "form\u000Cfeed",
      "del\u007Fchar",
      "esc\u001B[31m",
    ];
    for (const value of badValues) {
      const problem = woodpeckerEnvValueProblem("ECF_EXTRA", value);
      expect(problem, JSON.stringify(value)).not.toBeNull();
      expect(problem, JSON.stringify(value)).toMatch(/line-injecting control characters/);
    }
  });

  it("keeps tab, quotes and backslashes legal (renderer escaping, not refusal)", () => {
    for (const value of ["col1\tcol2", 'say "hello"', "C:\\Program Files\\ecf", "http://p:8080/a?b=c&d=e", "plain"]) {
      expect(woodpeckerEnvValueProblem("ECF_EXTRA", value), JSON.stringify(value)).toBeNull();
    }
  });
});

describe("systemd EnvironmentFile escaping", () => {
  it("leaves plain-token values unquoted-eligible", () => {
    expect(SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN.test("https://wp.internal:8080/path")).toBe(true);
    expect(SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN.test("has space")).toBe(false);
    expect(SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN.test('say "hi"')).toBe(false);
    expect(SYSTEMD_ENV_FILE_PLAIN_VALUE_PATTERN.test("back\\slash")).toBe(false);
  });

  it("escapes backslashes and double quotes for systemd double-quoted strings", () => {
    expect(escapeSystemdEnvFileValue("C:\\Program Files\\ecf")).toBe("C:\\\\Program Files\\\\ecf");
    expect(escapeSystemdEnvFileValue('say "hello" now')).toBe('say \\"hello\\" now');
    // Round-trip through systemd's unquoting restores the exact value.
    const unquote = (escaped: string): string => {
      let out = "";
      for (let i = 0; i < escaped.length; i++) {
        if (escaped[i] === "\\" && i + 1 < escaped.length) {
          i++;
          out += escaped[i] === "n" ? "\n" : escaped[i];
        } else {
          out += escaped[i];
        }
      }
      return out;
    };
    for (const value of ["C:\\x\\y", 'a "quoted" term', "plain", "tab\there"]) {
      expect(unquote(escapeSystemdEnvFileValue(value))).toBe(value);
    }
  });

  it("an escaping variant can no longer terminate the quoting (regression: escape smuggling)", () => {
    const hostile = 'x\\nWOODPECKER_AGENT_SECRET=evil'; // a literal backslash, not a newline
    const line = `ECF_EXTRA="${escapeSystemdEnvFileValue(hostile)}"`;
    // The value stays one physical line and the quoting stays intact.
    expect(line).toBe('ECF_EXTRA="x\\\\nWOODPECKER_AGENT_SECRET=evil"');
    expect(line.split("\n")).toHaveLength(1);
  });
});
