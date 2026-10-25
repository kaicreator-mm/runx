/**
 * T11 (#614) — module-cycle GUARD (acceptance: both known runtime import
 * cycles eliminated and LOCKED against recurrence).
 *
 * Reuses scripts/quality/cq10-runtime-graph.mjs (the runtime ESM graph:
 * erased type-only imports do NOT create edges; value imports/re-exports do).
 *
 * What this guard locks:
 *
 *   1. BOTH named cycles are gone — the CQ10 SCC list contains NO cycle at
 *      all (the v0.6.2 baseline had exactly two: the
 *      environment-agent-registry ↔ v06-service-lifecycle/start cluster and
 *      the reuse-catalog ↔ store cluster).
 *   2. UNKNOWN resolution is never an acyclic proof — for every source module
 *      in the T11 write-set packages (control-plane / storage / network src),
 *      any runtime edge the static scan could not resolve (dynamic import,
 *      require, unresolved relative) FAILS the guard; every package-alias
 *      unknown must be either a genuine external (node:* / npm package) or a
 *      workspace alias that resolves to packages/<name>/src/index.ts — and
 *      those resolved alias edges are FED BACK into the graph before the
 *      final SCC check. A cluster edge that dangles into UNKNOWN can never
 *      silently certify acyclicity.
 *   3. The alias-resolved runtime graph is ACYCLIC (SCC recomputed in-test),
 *      so a future re-introduction of either named cycle — through ANY of the
 *      cluster modules, including new internal extraction modules — fails
 *      this suite.
 *
 * External npm packages are treated as leaves (they cannot import workspace
 * sources), which is exactly why the alias-resolution step exists: workspace
 * aliases are the only unknowns that could hide an intra-repo cycle.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(testDir, "..");
const repoRoot = resolve(packageRoot, "../..");
const cq10Script = resolve(repoRoot, "scripts/quality/cq10-runtime-graph.mjs");

interface Cq10Unknown { from: string; kind: string; specifier?: string }
interface Cq10Edge { from: string; to: string; kind: string }
interface Cq10Graph {
  node_count: number; edge_count: number;
  cycles: string[][]; unknown: Cq10Unknown[]; edges: Cq10Edge[];
  completeness: string;
}

function loadGraph(): Cq10Graph {
  const out = execFileSync(process.execPath, [cq10Script, "--root", repoRoot], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out) as Cq10Graph;
}

/** The T11 write-set packages: every runtime edge from these must resolve. */
const WATCH_PREFIXES = [
  "packages/control-plane/src/",
  "packages/storage/src/",
  "packages/network/src/",
];
const inWatchSet = (from: string): boolean => WATCH_PREFIXES.some((p) => from.startsWith(p));

/** Workspace alias → the module the alias specifier resolves to. */
function resolveWorkspaceAlias(specifier: string): string | null {
  const m = /^@ecf\/([a-z0-9-]+)$/.exec(specifier);
  if (m == null) return null;
  const candidate = `packages/${m[1]}/src/index.ts`;
  return existsSync(resolve(repoRoot, candidate)) ? candidate : null;
}

/** True for genuine externals (node builtins and npm packages). */
const isExternalSpecifier = (specifier: string): boolean =>
  specifier.startsWith("node:") || !specifier.startsWith("@ecf/");

/** Tarjan SCC over the directed edge set; returns non-trivial components. */
function stronglyConnectedComponents(nodes: string[], edges: Cq10Edge[]): string[][] {
  const adj = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const { from, to } of edges) {
    if (adj.has(from) && adj.has(to)) adj.get(from)?.push(to);
  }
  let index = 0;
  const indexOf = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  const dfs = (v: string): void => {
    indexOf.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indexOf.has(w)) {
        dfs(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? 0, indexOf.get(w) ?? 0));
      }
    }
    if ((low.get(v) ?? 0) === (indexOf.get(v) ?? 0)) {
      const scc: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop();
        if (w !== undefined) {
          onStack.delete(w);
          scc.push(w);
        }
      } while (w !== undefined && w !== v);
      scc.sort();
      if (scc.length > 1 || (adj.get(v) ?? []).includes(v)) components.push(scc);
    }
  };
  for (const node of nodes) if (!indexOf.has(node)) dfs(node);
  return components.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
}

describe("T11 module-cycle guard (#614)", () => {
  const graph = loadGraph();

  it("CQ10 scan completes with only alias/dynamic unknowns (no unresolved relatives)", () => {
    const unresolved = graph.unknown.filter((u) => u.kind === "unresolved-relative");
    expect(unresolved).toEqual([]);
  });

  it("the two known runtime cycles are absent from the CQ10 SCC list", () => {
    const hasRegistryServiceCycle = graph.cycles.some((cycle) =>
      cycle.some((f) => f.endsWith("environment-agent-registry.ts")) &&
      cycle.some((f) => f.includes("v06-service")));
    const hasReuseStoreCycle = graph.cycles.some((cycle) =>
      cycle.some((f) => f.endsWith("reuse-catalog.ts")) &&
      cycle.some((f) => f.includes("store/")));
    expect(hasRegistryServiceCycle).toBe(false);
    expect(hasReuseStoreCycle).toBe(false);
    // Baseline had EXACTLY these two cycles; the locked state is zero cycles.
    expect(graph.cycles).toEqual([]);
  });

  it("no UNKNOWN runtime edge originates inside the T11 watch set (UNKNOWN is not acyclic proof)", () => {
    const watchUnknowns = graph.unknown.filter((u) => inWatchSet(u.from));
    // dynamic import / require / unresolved relative inside the watch set are
    // never acceptable — they would leave a potential cycle edge unjudged.
    const hardUnknowns = watchUnknowns.filter((u) =>
      u.kind === "dynamic-import" || u.kind === "require" || u.kind === "unresolved-relative");
    expect(hardUnknowns).toEqual([]);
    // Package aliases must be externals or resolvable workspace aliases.
    const badAliases = watchUnknowns
      .filter((u) => u.kind === "alias-or-external")
      .filter((u) => u.specifier != null && !isExternalSpecifier(u.specifier) &&
        resolveWorkspaceAlias(u.specifier) === null);
    expect(badAliases).toEqual([]);
  });

  it("alias-resolved runtime graph is ACYCLIC (both named cycles locked out)", () => {
    const nodeSet = new Set<string>();
    // The CQ10 JSON does not echo the node list; reconstruct it from edges.
    for (const e of graph.edges) {
      nodeSet.add(e.from);
      nodeSet.add(e.to);
    }
    const nodes = [...nodeSet].sort();
    const aliasEdges: Cq10Edge[] = [];
    for (const u of graph.unknown) {
      if (u.kind !== "alias-or-external" || u.specifier == null) continue;
      const target = resolveWorkspaceAlias(u.specifier);
      if (target != null && nodeSet.has(target)) {
        aliasEdges.push({ from: u.from, to: target, kind: "alias-resolved" });
      }
    }
    const cycles = stronglyConnectedComponents(nodes, [...graph.edges, ...aliasEdges]);
    expect(cycles).toEqual([]);
  });
});
