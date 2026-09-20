/**
 * Shared CLI plumbing: command context (injectable stdout/stderr/env/fetch),
 * control-plane target resolution and tiny table/JSON renderers.
 */
import { EcfError } from "@ecf/contracts";
import { loadConfig, defaultControlPlaneUrl } from "./config.ts";
import type { CliConfig } from "./config.ts";
import { CpClient } from "./http-client.ts";
import type { CliFetch } from "./http-client.ts";

export interface CommandContext {
  env: Record<string, string | undefined>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** Injectable fetch for the HTTP client (tests). */
  fetchImpl?: CliFetch;
}

export function defaultContext(): CommandContext {
  return {
    env: process.env as Record<string, string | undefined>,
    stdout: (s) => console.log(s),
    stderr: (s) => console.error(s),
  };
}

export interface CpTargetFlags {
  config?: string;
  cp?: string;
  token?: string;
}

export interface ResolvedTarget {
  config: CliConfig;
  baseUrl: string;
  token: string | null;
}

/**
 * Resolve the control-plane target for client commands:
 * `--cp` > `ECF_CP_URL` > config-derived listen URL;
 * `--token` > `ECF_ADMIN_TOKEN` > config.adminToken.
 */
export function resolveCpTarget(flags: CpTargetFlags, ctx: CommandContext): ResolvedTarget {
  const { config } = loadConfig(flags.config, ctx.env);
  const baseUrl = flags.cp ?? ctx.env.ECF_CP_URL ?? config.woodpecker?.controlPlaneUrl ?? defaultControlPlaneUrl(config);
  const token = flags.token ?? ctx.env.ECF_ADMIN_TOKEN ?? config.adminToken ?? null;
  return { config, baseUrl, token };
}

export function makeCpClient(flags: CpTargetFlags, ctx: CommandContext): { client: CpClient; target: ResolvedTarget } {
  const target = resolveCpTarget(flags, ctx);
  const client = new CpClient({ baseUrl: target.baseUrl, token: target.token, fetchImpl: ctx.fetchImpl });
  return { client, target };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export function printJson(ctx: CommandContext, data: unknown): void {
  ctx.stdout(JSON.stringify(data, null, 2));
}

export type Cell = string | number | boolean | null | undefined;

/** Fixed-width column table; null/undefined render as "-". */
export function formatTable(headers: string[], rows: Cell[][]): string {
  const strRows = rows.map((r) => r.map((c) => (c === null || c === undefined || c === "" ? "-" : String(c))));
  const widths = headers.map((h, i) => Math.max(h.length, ...strRows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i] ?? c.length)).join("  ").trimEnd();
  return [line(headers), line(widths.map((w) => "-".repeat(w))), ...strRows.map(line)].join("\n");
}

export function printTable(ctx: CommandContext, headers: string[], rows: Cell[][]): void {
  if (rows.length === 0) {
    ctx.stdout("(no rows)");
    return;
  }
  ctx.stdout(formatTable(headers, rows));
}

export function printKeyValues(ctx: CommandContext, entries: [string, Cell][]): void {
  const width = Math.max(...entries.map(([k]) => k.length));
  for (const [k, v] of entries) {
    ctx.stdout(`${k.padEnd(width)}  ${v === null || v === undefined || v === "" ? "-" : String(v)}`);
  }
}

/** Round to at most `digits` decimals without trailing zeros. */
export function fmtNum(n: number | null | undefined, digits = 4): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  const r = Math.round(n * 10 ** digits) / 10 ** digits;
  return String(r);
}

export function usageError(message: string): EcfError {
  return new EcfError("validation", message);
}
