/**
 * V06ProductRepository (T10) — v0.6 K01 bounded product projections and the
 * durable one-target SSH Gateway access grants. All statements route through
 * the shared Unit of Work; this module holds no handle and no transaction.
 */
import { EcfError, V06SshAccessGrantSchema, sha256Hex, stableStringify } from "@ecf/contracts";
import type { V06SshAccessGrant } from "@ecf/contracts";
import type { V06ProductKind, V06ProductRecord } from "./records.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Row } from "./unit-of-work.ts";

const V06_KINDS: readonly string[] = [
  "workspace_binding", "network_profile", "image_qualification",
  "application_revision", "service", "exposure", "effect_receipt",
];
function v06RecordKey(value: string, name: string): string {
  if (typeof value !== "string" || value.trim() !== value ||
      value.length < 1 || value.length > 256) {
    throw new EcfError("validation", `invalid v0.6 ${name}`);
  }
  return value;
}
/** v0.6 K01 never persists raw auth material. Actual secret resolution stays
 * behind the CP secret owner; this is a defense-in-depth storage boundary, not
 * a credential vault or a replacement for domain-specific DTO validation. */
function assertV06OpaqueSecrets(value: unknown): void {
  const stack: unknown[] = [value];
  const visited = new WeakSet<object>();
  let count = 0;
  while (stack.length > 0) {
    if (++count > 4096) throw new EcfError("validation", "v0.6 record payload too complex");
    const current = stack.pop();
    if (typeof current === "string") {
      if (/\b(?:Bearer|Basic)\s+\S+|\b(?:AKID|LTAI)[A-Za-z0-9]{8,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(current)) {
        throw new EcfError("validation", "v0.6 record includes inline credential material");
      }
      continue;
    }
    if (current == null || typeof current !== "object") continue;
    if (visited.has(current)) throw new EcfError("validation", "v0.6 record payload cannot contain shared/cyclic object state");
    visited.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, part] of Object.entries(current)) {
      if (/(?:secret|password|passwd|credential|api.?key|access.?key|private.?key|auth.?token|bearer)/i.test(key) &&
          !/(?:_ref|Ref|_id|Id)$/.test(key)) {
        throw new EcfError("validation", "v0.6 record requires an opaque secret reference");
      }
      stack.push(part);
    }
  }
}

function v06RecordFromRow(row: Row): V06ProductRecord {
  return {
    effective_tenant: String(row["effective_tenant"]),
    record_kind: String(row["record_kind"]) as V06ProductKind,
    record_id: String(row["record_id"]),
    revision: Number(row["revision"]),
    state: String(row["state"]),
    payload: JSON.parse(String(row["payload_json"])) as unknown,
    create_request_key: String(row["create_request_key"]),
    create_input_hash: String(row["create_input_hash"]),
    created_at: String(row["created_at"]),
    updated_at: String(row["updated_at"]),
  };
}

export class V06ProductRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- v0.6 K01: bounded product projections (not a second lifecycle owner) --
  getV06ProductRecord(input: {
    effective_tenant: string; record_kind: V06ProductKind; record_id: string;
  }): V06ProductRecord | undefined {
    v06RecordKey(input.effective_tenant, "tenant");
    v06RecordKey(input.record_id, "record id");
    if (!V06_KINDS.includes(input.record_kind)) throw new EcfError("validation", "unsupported v0.6 record kind");
    const row = this.uow.get(
      "SELECT * FROM v06_product_records WHERE effective_tenant=? AND record_kind=? AND record_id=?",
      input.effective_tenant, input.record_kind, input.record_id,
    );
    return row == null ? undefined : v06RecordFromRow(row);
  }

  /** Idempotent insert. A replay with different key/body is a conflict, not a write. */
  createV06ProductRecord(input: Omit<V06ProductRecord, "revision" | "create_input_hash">): V06ProductRecord {
    v06RecordKey(input.create_request_key, "request key");
    v06RecordKey(input.state, "state");
    v06RecordKey(input.created_at, "created time");
    v06RecordKey(input.updated_at, "updated time");
    const selector = {
      effective_tenant: input.effective_tenant,
      record_kind: input.record_kind,
      record_id: input.record_id,
    };
    // Calls the same scoped selector as reads: no global/foreign tenant scan.
    this.getV06ProductRecord(selector);
    assertV06OpaqueSecrets(input.payload);
    const payloadJson = stableStringify(input.payload);
    const createInputHash = sha256Hex(stableStringify({
      kind: input.record_kind, record_id: input.record_id,
      state: input.state, payload: input.payload,
    }));
    const changed = this.uow.run(
      `INSERT INTO v06_product_records
        (effective_tenant,record_kind,record_id,revision,state,payload_json,
         create_request_key,create_input_hash,created_at,updated_at)
       VALUES (?,?,?,1,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      input.effective_tenant, input.record_kind, input.record_id, input.state,
      payloadJson, input.create_request_key, createInputHash, input.created_at, input.updated_at,
    );
    const actual = this.getV06ProductRecord(selector);
    if (actual == null) throw new EcfError("conflict", "v0.6 request key already belongs to another record");
    if (changed === 0 && (actual.create_request_key !== input.create_request_key ||
        actual.create_input_hash !== createInputHash)) {
      throw new EcfError("conflict", "v0.6 record idempotency conflict");
    }
    return actual;
  }

  /** Optimistic one-writer CAS. The domain owner checks Lease/epoch/policy
   * BEFORE invoking this projection mutation and records ambiguous effects
   * separately; a SQLite change never proves an external side effect. */
  compareAndSwapV06ProductRecord(input: {
    effective_tenant: string; record_kind: V06ProductKind; record_id: string;
    expected_revision: number; next_state: string; next_payload: unknown; updated_at: string;
  }): V06ProductRecord {
    const selector = {
      effective_tenant: input.effective_tenant,
      record_kind: input.record_kind,
      record_id: input.record_id,
    };
    this.getV06ProductRecord(selector);
    if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) {
      throw new EcfError("validation", "invalid expected v0.6 revision");
    }
    v06RecordKey(input.next_state, "state");
    v06RecordKey(input.updated_at, "updated time");
    assertV06OpaqueSecrets(input.next_payload);
    const changed = this.uow.run(
      `UPDATE v06_product_records SET revision=revision+1,state=?,payload_json=?,updated_at=?
       WHERE effective_tenant=? AND record_kind=? AND record_id=? AND revision=?`,
      input.next_state, stableStringify(input.next_payload), input.updated_at,
      input.effective_tenant, input.record_kind, input.record_id, input.expected_revision,
    );
    if (changed !== 1) throw new EcfError("conflict", "v0.6 record revision conflict");
    const updated = this.getV06ProductRecord(selector);
    if (updated == null) throw new EcfError("internal", "v0.6 record disappeared after CAS");
    return updated;
  }

  // -- SSH S1: durable, one-target Gateway access grants (no private keys) --
  getV06SshAccessGrant(grantId: string): V06SshAccessGrant | undefined {
    v06RecordKey(grantId, "SSH grant id");
    const row = this.uow.get(
      "SELECT * FROM v06_ssh_access_grants WHERE grant_id=?", grantId,
    );
    if (row == null) return undefined;
    try {
      const grant = V06SshAccessGrantSchema.parse(JSON.parse(String(row["payload_json"])));
      if (grant.grant_id !== grantId ||
          grant.effective_tenant !== row["effective_tenant"] ||
          grant.deployment_id !== row["deployment_id"] ||
          grant.gateway_id !== row["gateway_id"] ||
          grant.client_gateway_key_fingerprint !== row["client_gateway_key_fingerprint"] ||
          grant.state !== row["state"] || grant.revision !== row["revision"]) {
        throw new Error("SSH grant projection metadata does not match");
      }
      return grant;
    } catch { throw new EcfError("internal", "durable SSH grant is invalid"); }
  }

  /** The SSH daemon may look up only its exact authenticated Gateway key. */
  getActiveV06SshAccessGrantByGatewayKey(input: {
    gateway_id: string; client_gateway_key_fingerprint: string;
  }): V06SshAccessGrant | undefined {
    v06RecordKey(input.gateway_id, "SSH Gateway id");
    v06RecordKey(input.client_gateway_key_fingerprint, "SSH key fingerprint");
    const row = this.uow.get(
      "SELECT grant_id FROM v06_ssh_access_grants WHERE gateway_id=? AND client_gateway_key_fingerprint=? AND state='ACTIVE'",
      input.gateway_id, input.client_gateway_key_fingerprint,
    );
    return row == null ? undefined : this.getV06SshAccessGrant(String(row["grant_id"]));
  }

  /** Exact replay is idempotent; another active grant for same Gateway key conflicts. */
  createV06SshAccessGrant(raw: V06SshAccessGrant): V06SshAccessGrant {
    const grant = V06SshAccessGrantSchema.parse(raw);
    if (grant.state !== "ACTIVE" || grant.revision !== 1) {
      throw new EcfError("validation", "SSH grant creation must be ACTIVE revision 1");
    }
    const payload = stableStringify(grant);
    this.uow.run(
      "INSERT INTO v06_ssh_access_grants (grant_id,effective_tenant,deployment_id,gateway_id,client_gateway_key_fingerprint,state,revision,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      grant.grant_id, grant.effective_tenant, grant.deployment_id,
      grant.gateway_id, grant.client_gateway_key_fingerprint, grant.state,
      grant.revision, payload, grant.issued_at, grant.issued_at,
    );
    const existing = this.getV06SshAccessGrant(grant.grant_id);
    if (existing == null || stableStringify(existing) !== payload) {
      throw new EcfError("conflict", "SSH grant id/key already in use");
    }
    return existing;
  }

  /** Monotonic terminal CAS; old/parallel mutation can never reopen a grant. */
  transitionV06SshAccessGrant(input: {
    grant_id: string; expected_revision: number;
    terminal_state: "REVOKED" | "EXPIRED"; updated_at: string;
  }): V06SshAccessGrant {
    if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1 ||
        !Number.isFinite(Date.parse(input.updated_at))) {
      throw new EcfError("validation", "invalid SSH grant CAS metadata");
    }
    const current = this.getV06SshAccessGrant(input.grant_id);
    if (current == null || current.state !== "ACTIVE" ||
        current.revision !== input.expected_revision) {
      throw new EcfError("conflict", "SSH grant is not current/ACTIVE");
    }
    const next = V06SshAccessGrantSchema.parse({
      ...current, state: input.terminal_state, revision: current.revision + 1,
    });
    const changed = this.uow.run(
      "UPDATE v06_ssh_access_grants SET state=?,revision=?,payload_json=?,updated_at=? WHERE grant_id=? AND state='ACTIVE' AND revision=?",
      next.state, next.revision, stableStringify(next), input.updated_at,
      input.grant_id, input.expected_revision,
    );
    if (changed !== 1) throw new EcfError("conflict", "SSH grant CAS failed");
    return next;
  }

}
