/**
 * AgentRepository (T10) — the agents aggregate: agent presence rows, fixed
 * pool node capacity ledgers, network usage and job assignments.
 * All statements route through the shared Unit of Work; this module holds no
 * handle and no transaction.
 */
import type { FixedPoolNode, Timestamp } from "@ecf/contracts";
import { json, rowToAgent, rowToAssignment, rowToNetworkUsage } from "./row-codecs.ts";
import type { AgentRecord, AssignmentRecord, NetworkUsageRecord } from "./records.ts";
import { StoreUnitOfWork, b } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

export class AgentRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- pool nodes ---------------------------------------------------------------

  upsertPoolNode(node: FixedPoolNode, at: Timestamp): void {
    this.uow.run(
      `INSERT INTO pool_nodes (node_id, payload_json, updated_at) VALUES (?,?,?) ON CONFLICT(node_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      node.node_id,
      JSON.stringify(node),
      at,
    );
  }
  getPoolNode(nodeId: string): FixedPoolNode | undefined {
    const row = this.uow.get(`SELECT payload_json FROM pool_nodes WHERE node_id = ?`, nodeId);
    return row ? json<FixedPoolNode>(row, "payload_json") : undefined;
  }
  listPoolNodes(): FixedPoolNode[] {
    return this.uow.all(`SELECT payload_json FROM pool_nodes ORDER BY node_id ASC`).map((row) =>
      json<FixedPoolNode>(row, "payload_json"),
    );
  }
  allocatePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean {
    // Atomic capacity check + increment (§8.1): the WHERE clause re-reads the
    // JSON ledger, so concurrent allocators can never oversubscribe the node.
    return (
      this.uow.run(
        `UPDATE pool_nodes SET payload_json = json_set(payload_json, '$.cpu_allocated', CAST(json_extract(payload_json,'$.cpu_allocated') + ? AS INTEGER), '$.memory_gib_allocated', json_extract(payload_json,'$.memory_gib_allocated') + ?), updated_at = ? WHERE node_id = ? AND json_extract(payload_json,'$.status') = 'online' AND (json_extract(payload_json,'$.cpu_total') - json_extract(payload_json,'$.cpu_allocated')) >= ? AND (json_extract(payload_json,'$.memory_gib_total') - json_extract(payload_json,'$.memory_gib_allocated')) >= ?`,
        cpu,
        memoryGib,
        at,
        nodeId,
        cpu,
        memoryGib,
      ) > 0
    );
  }
  releasePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean {
    return (
      this.uow.run(
        `UPDATE pool_nodes SET payload_json = json_set(payload_json, '$.cpu_allocated', MAX(CAST(json_extract(payload_json,'$.cpu_allocated') - ? AS INTEGER), 0), '$.memory_gib_allocated', MAX(json_extract(payload_json,'$.memory_gib_allocated') - ?, 0)), updated_at = ? WHERE node_id = ?`,
        cpu,
        memoryGib,
        at,
        nodeId,
      ) > 0
    );
  }

  // -- agents -------------------------------------------------------------------

  upsertAgent(agent: AgentRecord): void {
    this.uow.run(
      `INSERT INTO agents (agent_id, lease_id, epoch, token_hash, last_seen, state, idle_since) VALUES (?,?,?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET lease_id = excluded.lease_id, epoch = excluded.epoch, token_hash = COALESCE(excluded.token_hash, agents.token_hash), last_seen = excluded.last_seen, state = excluded.state, idle_since = excluded.idle_since`,
      agent.agent_id,
      agent.lease_id,
      agent.epoch,
      agent.token_hash,
      agent.last_seen,
      agent.state,
      agent.idle_since ?? null,
    );
  }
  getAgent(agentId: string): AgentRecord | undefined {
    const row = this.uow.get(`SELECT * FROM agents WHERE agent_id = ?`, agentId);
    return row ? rowToAgent(row) : undefined;
  }
  listAgents(): AgentRecord[] {
    return this.uow.all(`SELECT * FROM agents ORDER BY agent_id ASC`).map(rowToAgent);
  }
  findAgentByLease(leaseId: string): AgentRecord | undefined {
    const row = this.uow.get(`SELECT * FROM agents WHERE lease_id = ? ORDER BY last_seen DESC LIMIT 1`, leaseId);
    return row ? rowToAgent(row) : undefined;
  }

  // -- network usage -----------------------------------------------------------

  upsertNetworkUsage(usage: NetworkUsageRecord): void {
    this.uow.run(
      `INSERT INTO network_usage (job_id, lease_id, external_bytes, internal_bytes, estimated_cost, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(lease_id) DO UPDATE SET job_id = COALESCE(excluded.job_id, network_usage.job_id), external_bytes = excluded.external_bytes, internal_bytes = excluded.internal_bytes, estimated_cost = excluded.estimated_cost, updated_at = excluded.updated_at`,
      usage.job_id,
      usage.lease_id,
      usage.external_bytes,
      usage.internal_bytes,
      usage.estimated_cost,
      usage.updated_at,
    );
  }
  getNetworkUsageByLease(leaseId: string): NetworkUsageRecord | undefined {
    const row = this.uow.get(`SELECT * FROM network_usage WHERE lease_id = ?`, leaseId);
    return row ? rowToNetworkUsage(row) : undefined;
  }
  getNetworkUsageByJob(jobId: string): NetworkUsageRecord | undefined {
    const row = this.uow.get(`SELECT * FROM network_usage WHERE job_id = ? ORDER BY updated_at DESC LIMIT 1`, jobId);
    return row ? rowToNetworkUsage(row) : undefined;
  }

  // -- assignments -----------------------------------------------------------------

  insertAssignment(assignment: AssignmentRecord): void {
    this.uow.run(
      `INSERT OR IGNORE INTO assignments (lease_id, job_id, issued_at, delivered) VALUES (?,?,?,?)`,
      assignment.lease_id,
      assignment.job_id,
      assignment.issued_at,
      b(assignment.delivered),
    );
  }
  nextAssignment(leaseKey: string): AssignmentRecord | undefined {
    // Deliver undelivered assignments first; redeliver a delivered one only
    // while its job is still Acquiring (agent restarted before acking).
    const row = this.uow.get(
      `SELECT a.lease_id, a.job_id, a.issued_at, a.delivered FROM assignments a JOIN jobs j ON j.id = a.job_id WHERE a.lease_id = ? AND (a.delivered = 0 OR j.state = 'Acquiring') AND j.state NOT IN ('Completed','Failed','Interrupted','Cancelled') AND j.cancel_requested = 0 ORDER BY a.delivered ASC, a.issued_at ASC LIMIT 1`,
      leaseKey,
    );
    return row ? rowToAssignment(row) : undefined;
  }
  markAssignmentDelivered(leaseKey: string, jobId: string): void {
    this.uow.run(`UPDATE assignments SET delivered = 1 WHERE lease_id = ? AND job_id = ?`, leaseKey, jobId);
  }
  deleteAssignmentsForJob(jobId: string): void {
    this.uow.run(`DELETE FROM assignments WHERE job_id = ?`, jobId);
  }
  findAssignmentsForJob(jobId: string): AssignmentRecord[] {
    return this.uow.all(`SELECT * FROM assignments WHERE job_id = ? ORDER BY issued_at ASC`, jobId).map(rowToAssignment);
  }
  listAssignments(leaseKey?: string): AssignmentRecord[] {
    return leaseKey === undefined
      ? this.uow.all(`SELECT * FROM assignments ORDER BY issued_at ASC`).map(rowToAssignment)
      : this.uow.all(`SELECT * FROM assignments WHERE lease_id = ? ORDER BY issued_at ASC`, leaseKey).map(rowToAssignment);
  }
}
