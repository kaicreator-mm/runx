/**
 * WoodpeckerRepository (T10) — Woodpecker agent lease rows (§14). All
 * statements route through the shared Unit of Work; this module holds no
 * handle and no transaction.
 */
import { rowToWoodpeckerLease } from "./row-codecs.ts";
import type { WoodpeckerLeaseRow } from "./records.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Row } from "./unit-of-work.ts";

export class WoodpeckerRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- woodpecker agent leases (§14) -------------------------------------------

  insertWoodpeckerLease(row: WoodpeckerLeaseRow): void {
    this.uow.run(
      `INSERT INTO woodpecker_leases (lease_id, agent_name, job_id, node_id, cpu, memory_gib, bootstrap_json, created_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(lease_id) DO UPDATE SET agent_name = excluded.agent_name, job_id = excluded.job_id, node_id = excluded.node_id, cpu = excluded.cpu, memory_gib = excluded.memory_gib, bootstrap_json = excluded.bootstrap_json`,
      row.lease_id,
      row.agent_name,
      row.job_id,
      row.node_id,
      row.cpu,
      row.memory_gib,
      JSON.stringify(row.bootstrap),
      row.created_at,
    );
  }
  getWoodpeckerLease(leaseId: string): WoodpeckerLeaseRow | undefined {
    const row = this.uow.get(`SELECT * FROM woodpecker_leases WHERE lease_id = ?`, leaseId);
    return row ? rowToWoodpeckerLease(row) : undefined;
  }
  listWoodpeckerLeases(): WoodpeckerLeaseRow[] {
    return this.uow.all(`SELECT * FROM woodpecker_leases ORDER BY created_at ASC, lease_id ASC`).map(rowToWoodpeckerLease);
  }

  /**
   * B02 (#647): agent_name for exactly the requested lease ids — bounded
   * lookups for the autoscaler hot path instead of loading the whole side
   * table (which grew unboundedly with terminal history, #636).
   */
  getAgentNamesByLease(leaseIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    for (let i = 0; i < leaseIds.length; i += 500) {
      const chunk = leaseIds.slice(i, i + 500);
      if (chunk.length === 0) continue;
      const marks = chunk.map(() => "?").join(",");
      for (const row of this.uow.all(
        `SELECT lease_id, agent_name FROM woodpecker_leases WHERE lease_id IN (${marks})`,
        ...chunk,
      )) {
        const name = row["agent_name"];
        const id = row["lease_id"];
        if (typeof name === "string" && typeof id === "string") out.set(id, name);
      }
    }
    return out;
  }
}
