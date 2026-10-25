/**
 * ReuseCatalogRepository (T10) — the T-002 reuse catalog aggregate: catalog
 * rows and publication attempts. The fenced publication claim and the
 * epoch/token CAS transition execute inside ONE StoreUnitOfWork.immediate()
 * on the shared handle. This module holds no handle and issues no
 * BEGIN/COMMIT/ROLLBACK statements.
 */
import type { Timestamp } from "@ecf/contracts";
// T11 (#614): neutral lifecycle vocabulary + record types resolve from the
// dedicated leaf (./reuse-catalog-types.ts), never from the service module —
// this removes the runtime edge store → reuse-catalog.ts that closed the
// reuse-catalog ↔ store cycle. Same single definitions (F0 identity).
import { REUSE_CATALOG_STATES, REUSE_CATALOG_TRANSITION_OUTCOMES, REUSE_CATALOG_TRANSITIONS } from "./reuse-catalog-types.ts";
import type {
  ReuseCatalogPublicationOutcome,
  ReuseCatalogPublicationRecord,
  ReuseCatalogRecord,
  ReuseCatalogState,
} from "./reuse-catalog-types.ts";
import { ReuseCatalogStoreError } from "./errors.ts";
import type {
  ClaimReuseCatalogPublicationInput,
  ClaimReuseCatalogPublicationResult,
  ReuseCatalogTransitionInput,
} from "./store-contract.ts";
import { StoreUnitOfWork, b } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

// -- T-002 reuse catalog ------------------------------------------------------
// Strict row mappers for reuse_catalog / reuse_catalog_publications: corrupt
// durable catalog rows throw ReuseCatalogStoreError (fail closed) instead of
// returning a plausible-but-wrong record. Catalog corruption degrades to a
// miss at the service boundary — never to a fabricated serve-able record.

function reuseString(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new ReuseCatalogStoreError("validation", `column ${key} is not text`);
  return value;
}

function reuseNullableString(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new ReuseCatalogStoreError("validation", `column ${key} is not text`);
  return value;
}

function reuseNumber(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new ReuseCatalogStoreError("validation", `column ${key} is not numeric`);
}

function reuseNullableNumber(row: Row, key: string): number | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new ReuseCatalogStoreError("validation", `column ${key} is not numeric`);
}

function reuseJson(row: Row, key: string): unknown {
  const value = row[key];
  if (typeof value !== "string") throw new ReuseCatalogStoreError("validation", `column ${key} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new ReuseCatalogStoreError("validation", `column ${key} is invalid JSON`);
  }
}

function reuseNullableJson(row: Row, key: string): unknown | null {
  const value = row[key];
  if (value == null) return null;
  return reuseJson(row, key);
}

function rowToReuseCatalog(row: Row): ReuseCatalogRecord {
  const state = reuseString(row, "state");
  if (!(REUSE_CATALOG_STATES as readonly string[]).includes(state)) {
    throw new ReuseCatalogStoreError("validation", `unknown reuse catalog state ${state}`);
  }
  return {
    fingerprint: reuseString(row, "fingerprint"),
    canonical_json: reuseString(row, "canonical_json"),
    ecosystem: reuseString(row, "ecosystem"),
    object_kind: reuseString(row, "object_kind"),
    sharing_scope: reuseString(row, "sharing_scope") as ReuseCatalogRecord["sharing_scope"],
    tenant_id: reuseNullableString(row, "tenant_id"),
    authority_id: reuseString(row, "authority_id"),
    size_bytes: reuseNullableNumber(row, "size_bytes"),
    state: state as ReuseCatalogState,
    verified: reuseNumber(row, "verified") !== 0,
    verification: reuseNullableJson(row, "verification_json"),
    admission: reuseNullableJson(row, "admission_json"),
    body_ref: reuseNullableString(row, "body_ref"),
    publication_epoch: reuseNumber(row, "publication_epoch"),
    staging_token: reuseNullableString(row, "staging_token"),
    rejection_code: reuseNullableString(row, "rejection_code"),
    reason: reuseNullableString(row, "reason"),
    evicted_bytes: reuseNullableNumber(row, "evicted_bytes"),
    eviction_reason: reuseNullableString(row, "eviction_reason") as ReuseCatalogRecord["eviction_reason"],
    created_at: reuseString(row, "created_at"),
    updated_at: reuseString(row, "updated_at"),
    available_at: reuseNullableString(row, "available_at"),
  };
}

function rowToReuseCatalogPublication(row: Row): ReuseCatalogPublicationRecord {
  return {
    fingerprint: reuseString(row, "fingerprint"),
    publication_epoch: reuseNumber(row, "publication_epoch"),
    staging_token: reuseString(row, "staging_token"),
    outcome: reuseString(row, "outcome") as ReuseCatalogPublicationOutcome,
    created_at: reuseString(row, "created_at"),
    updated_at: reuseString(row, "updated_at"),
  };
}

export class ReuseCatalogRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- T-002 reuse catalog ----------------------------------------------------
  // Short BEGIN IMMEDIATE transactions (same pattern as the RT003/build-op and
  // break-glass claim paths): each transaction-sensitive method re-reads the
  // current row, guards it, and mutates inside ONE transaction so the
  // publication fence cannot be split across racing calls.

  private insertReuseCatalogPublicationRow(
    fingerprint: string,
    publicationEpoch: number,
    stagingToken: string,
    outcome: ReuseCatalogPublicationOutcome,
    at: Timestamp,
  ): void {
    this.uow.run(
      `INSERT OR IGNORE INTO reuse_catalog_publications (fingerprint, publication_epoch, staging_token, outcome, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
      fingerprint,
      publicationEpoch,
      stagingToken,
      outcome,
      at,
      at,
    );
  }

  claimReuseCatalogPublication(input: ClaimReuseCatalogPublicationInput): ClaimReuseCatalogPublicationResult {
    const record = input.record;
    if (record.state !== "FETCHING" || record.publication_epoch !== 1) {
      throw new ReuseCatalogStoreError("validation", "publication claim requires a FETCHING record at epoch 1");
    }
    if (
      typeof input.stagingToken !== "string" ||
      input.stagingToken.length < 1 ||
      input.stagingToken.length > 128 ||
      record.staging_token !== input.stagingToken
    ) {
      throw new ReuseCatalogStoreError("validation", "publication claim requires a matching bounded staging token");
    }
    return this.uow.immediate(() => {
      const row = this.uow.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, record.fingerprint);
      if (!row) {
        this.uow.run(
          `INSERT INTO reuse_catalog (fingerprint, canonical_json, ecosystem, object_kind, sharing_scope, tenant_id, authority_id, size_bytes, state, verified, verification_json, admission_json, body_ref, publication_epoch, staging_token, rejection_code, reason, evicted_bytes, eviction_reason, created_at, updated_at, available_at) VALUES (?,?,?,?,?,?,?,?,?,0,NULL,?,NULL,1,?,NULL,NULL,NULL,NULL,?,?,NULL)`,
          record.fingerprint,
          record.canonical_json,
          record.ecosystem,
          record.object_kind,
          record.sharing_scope,
          record.tenant_id,
          record.authority_id,
          record.size_bytes,
          record.state,
          record.admission == null ? null : JSON.stringify(record.admission),
          input.stagingToken,
          record.created_at,
          input.now,
        );
        this.insertReuseCatalogPublicationRow(record.fingerprint, 1, input.stagingToken, "open", input.now);
        const created = this.uow.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, record.fingerprint);
        return { kind: "created", record: rowToReuseCatalog(created as Row) };
      }
      const current = rowToReuseCatalog(row);
      if (current.canonical_json !== record.canonical_json) {
        throw new ReuseCatalogStoreError(
          "conflict",
          `reuse catalog fingerprint ${record.fingerprint} already exists with a different canonical identity`,
        );
      }
      if (current.state === "REJECTED" || current.state === "QUARANTINED") {
        throw new ReuseCatalogStoreError(
          "invalid_state",
          `reuse catalog identity is terminally ${current.state}; re-admission requires policy action`,
        );
      }
      if (current.staging_token === input.stagingToken) {
        return { kind: "replayed", record: current };
      }
      if (current.state === "EVICTED") {
        const nextEpoch = current.publication_epoch + 1;
        const changes = this.uow.run(
          `UPDATE reuse_catalog SET state = 'FETCHING', verified = 0, verification_json = NULL, body_ref = NULL, publication_epoch = ?, staging_token = ?, rejection_code = NULL, reason = NULL, evicted_bytes = NULL, eviction_reason = NULL, available_at = NULL, updated_at = ? WHERE fingerprint = ? AND state = 'EVICTED' AND publication_epoch = ?`,
          nextEpoch,
          input.stagingToken,
          input.now,
          record.fingerprint,
          current.publication_epoch,
        );
        if (changes !== 1) {
          throw new ReuseCatalogStoreError("fence", "re-admission lost the eviction-state CAS; zero mutation");
        }
        this.insertReuseCatalogPublicationRow(record.fingerprint, nextEpoch, input.stagingToken, "open", input.now);
        const readmitted = this.uow.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, record.fingerprint);
        return { kind: "readmitted", record: rowToReuseCatalog(readmitted as Row) };
      }
      throw new ReuseCatalogStoreError(
        "conflict",
        `a live publication (state ${current.state}, epoch ${current.publication_epoch}) already owns this reuse catalog identity`,
      );
    });
  }

  getReuseCatalogRecord(fingerprint: string): ReuseCatalogRecord | undefined {
    const row = this.uow.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, fingerprint);
    return row ? rowToReuseCatalog(row) : undefined;
  }

  transitionReuseCatalog(input: ReuseCatalogTransitionInput): ReuseCatalogRecord {
    const allowedTo = REUSE_CATALOG_TRANSITIONS[input.from];
    if (allowedTo == null || !allowedTo.includes(input.to)) {
      throw new ReuseCatalogStoreError(
        "invalid_state",
        `reuse catalog transition ${input.from} → ${input.to} is not a legal lifecycle edge`,
      );
    }
    return this.uow.immediate(() => {
      const row = this.uow.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, input.fingerprint);
      if (!row) throw new ReuseCatalogStoreError("not_found", `reuse catalog identity ${input.fingerprint} is absent`);
      const current = rowToReuseCatalog(row);
      if (current.state !== input.from) {
        throw new ReuseCatalogStoreError(
          "invalid_state",
          `reuse catalog row is ${current.state}, not the required ${input.from}`,
        );
      }
      if (current.publication_epoch !== input.publicationEpoch) {
        throw new ReuseCatalogStoreError(
          "fence",
          `publication epoch ${input.publicationEpoch} does not own this identity (current ${current.publication_epoch})`,
        );
      }
      if ((current.staging_token ?? null) !== (input.stagingToken ?? null)) {
        throw new ReuseCatalogStoreError("fence", "staging token does not own this publication");
      }
      const patch = input.patch ?? {};
      let verified = current.verified;
      if (patch.verified !== undefined) verified = patch.verified;
      let bodyRef: string | null = current.body_ref;
      if (patch.body_ref !== undefined) bodyRef = patch.body_ref;
      const verificationJson =
        patch.verification !== undefined
          ? patch.verification == null
            ? null
            : JSON.stringify(patch.verification)
          : current.verification == null
            ? null
            : JSON.stringify(current.verification);
      const wantsAvailable = input.to === "AVAILABLE";
      if (wantsAvailable && (!verified || bodyRef == null)) {
        throw new ReuseCatalogStoreError(
          "validation",
          "publication to AVAILABLE requires a verified row and a confirmed body reference (fail closed)",
        );
      }
      const changes = this.uow.run(
        `UPDATE reuse_catalog SET state = ?, verified = ?, verification_json = ?, body_ref = ?, size_bytes = COALESCE(?, size_bytes), rejection_code = ?, reason = ?, evicted_bytes = COALESCE(?, evicted_bytes), eviction_reason = COALESCE(?, eviction_reason), available_at = ?, updated_at = ? WHERE fingerprint = ? AND state = ? AND publication_epoch = ? AND staging_token IS ?${wantsAvailable ? " AND verified = 1" : ""}`,
        input.to,
        b(verified),
        verificationJson,
        bodyRef,
        patch.size_bytes ?? null,
        patch.rejection_code !== undefined ? patch.rejection_code : current.rejection_code,
        patch.reason !== undefined ? patch.reason : current.reason,
        patch.evicted_bytes ?? null,
        patch.eviction_reason ?? null,
        wantsAvailable ? input.updatedAt : current.available_at,
        input.updatedAt,
        input.fingerprint,
        input.from,
        input.publicationEpoch,
        input.stagingToken ?? null,
      );
      if (changes !== 1) {
        throw new ReuseCatalogStoreError("fence", "transition lost the epoch/token CAS; zero mutation");
      }
      const outcome = REUSE_CATALOG_TRANSITION_OUTCOMES[input.to];
      if (outcome) {
        this.uow.run(
          `UPDATE reuse_catalog_publications SET outcome = ?, updated_at = ? WHERE fingerprint = ? AND publication_epoch = ?`,
          outcome,
          input.updatedAt,
          input.fingerprint,
          input.publicationEpoch,
        );
      }
      const updated = this.uow.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, input.fingerprint);
      return rowToReuseCatalog(updated as Row);
    });
  }

  listUnfinishedReuseCatalog(): ReuseCatalogRecord[] {
    return this.uow.all(
      `SELECT * FROM reuse_catalog WHERE state IN ('FETCHING','STAGING','VERIFIED','EVICTING') ORDER BY created_at ASC, fingerprint ASC`,
    ).map(rowToReuseCatalog);
  }

  listReuseCatalogPublications(fingerprint: string): ReuseCatalogPublicationRecord[] {
    return this.uow.all(
      `SELECT * FROM reuse_catalog_publications WHERE fingerprint = ? ORDER BY publication_epoch ASC`,
      fingerprint,
    ).map(rowToReuseCatalogPublication);
  }
}
