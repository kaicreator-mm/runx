/**
 * RegistryRepository (T10) — external registry snapshots: the fetched
 * upstream catalog rows and the D002 node image registry (singleton state +
 * revisions). Multi-write seed/register/activate stay whole on the shared
 * Unit of Work transaction authority. This module holds no handle and starts
 * no transaction of its own — the BEGIN/COMMIT/ROLLBACK statements of the
 * moved methods are executed by StoreUnitOfWork.exec via its unitary API.
 */
import { EcfError, NodeImageRevisionSchema } from "@ecf/contracts";
import type { NodeImageRevision, Timestamp } from "@ecf/contracts";
import { canonicalNodeImageJson } from "../config.ts";
import { json, rowToNodeImageRevision, str, strOrNull } from "./row-codecs.ts";
import type { CatalogRecord, NodeImageRegistrySnapshot } from "./records.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Row } from "./unit-of-work.ts";

export class RegistryRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- catalog -------------------------------------------------------------------

  insertCatalog(entry: CatalogRecord): void {
    this.uow.run(
      `INSERT INTO catalog (id, fetched_at, payload_json) VALUES (?,?,?)`,
      entry.id,
      entry.fetched_at,
      JSON.stringify(entry.payload),
    );
  }
  getLatestCatalog(): CatalogRecord | undefined {
    const row = this.uow.get(`SELECT * FROM catalog ORDER BY fetched_at DESC, rowid DESC LIMIT 1`);
    return row
      ? { id: str(row, "id"), fetched_at: str(row, "fetched_at"), payload: json<unknown>(row, "payload_json") }
      : undefined;
  }

  // -- node image registry (D002) ---------------------------------------------

  private nodeImageStateRow(): Row | undefined {
    return this.uow.get(`SELECT * FROM node_image_registry_state WHERE singleton = 1`);
  }
  private insertNodeImageRevisionRow(revision: NodeImageRevision): void {
    this.uow.run(
      `INSERT INTO node_image_revisions (revision_id, payload_json, created_at) VALUES (?,?,?)`,
      revision.revision_id,
      JSON.stringify(revision),
      revision.created_at,
    );
  }

  /**
   * Durable snapshot + corruption guard (D002):
   *   state absent + revisions > 0  => corrupt (fail closed)
   *   state present + active unknown => corrupt (fail closed; never "newest")
   */
  private durableNodeImageSnapshot(): NodeImageRegistrySnapshot {
    const state = this.nodeImageStateRow();
    const revisions = this.uow.all(`SELECT * FROM node_image_revisions ORDER BY created_at DESC, revision_id ASC`).map(
      rowToNodeImageRevision,
    );
    if (!state) {
      if (revisions.length > 0)
        throw new EcfError(
          "internal",
          "node image registry durable state is corrupt: revision rows exist without the singleton initialization marker",
        );
      return { initialized: false, revisions: [], activeRevisionId: null };
    }
    const active = strOrNull(state, "active_revision_id");
    if (active !== null && !revisions.some((r) => r.revision_id === active))
      throw new EcfError(
        "internal",
        `node image registry durable state is corrupt: active revision ${active} has no durable revision row`,
      );
    return { initialized: true, revisions, activeRevisionId: active };
  }
  getNodeImageRegistrySnapshot(): NodeImageRegistrySnapshot {
    return this.durableNodeImageSnapshot();
  }
  seedNodeImageRegistry(
    revisions: readonly NodeImageRevision[],
    activeRevisionId: string | null,
    at: Timestamp,
  ): NodeImageRegistrySnapshot {
    this.uow.begin();
    try {
      const state = this.nodeImageStateRow();
      if (state) {
        // Already-initialized durable authority: config must not rewrite it.
        this.uow.commit();
        return this.durableNodeImageSnapshot();
      }
      if (this.uow.all(`SELECT revision_id FROM node_image_revisions`).length > 0)
        throw new EcfError(
          "internal",
          "node image registry durable state is corrupt: revision rows exist without the singleton initialization marker",
        );
      const byId = new Map<string, NodeImageRevision>();
      for (const revision of revisions) {
        const parsed = NodeImageRevisionSchema.parse(revision);
        const seen = byId.get(parsed.revision_id);
        if (seen && canonicalNodeImageJson(seen) !== canonicalNodeImageJson(parsed))
          throw new EcfError(
            "conflict",
            `node image seed contains conflicting payloads for revision ${parsed.revision_id}`,
          );
        if (!seen) byId.set(parsed.revision_id, parsed);
      }
      if (activeRevisionId !== null && !byId.has(activeRevisionId))
        throw new EcfError(
          "validation",
          `active node image revision ${activeRevisionId} is not among the seeded revisions`,
        );
      for (const parsed of byId.values()) this.insertNodeImageRevisionRow(parsed);
      this.uow.run(
        `INSERT INTO node_image_registry_state (singleton, active_revision_id, initialized_at, updated_at) VALUES (1,?,?,?)`,
        activeRevisionId,
        at,
        at,
      );
      this.uow.commit();
    } catch (err) {
      this.uow.rollbackQuietly();
      throw err;
    }
    return this.durableNodeImageSnapshot();
  }
  registerNodeImageRevision(revision: NodeImageRevision, activate: boolean, at: Timestamp): NodeImageRegistrySnapshot {
    const parsed = NodeImageRevisionSchema.parse(revision);
    this.uow.begin();
    try {
      if (!this.nodeImageStateRow())
        throw new EcfError(
          "internal",
          "node image registry is not initialized; seed from config before runtime registration",
        );
      const existingRow = this.uow.get(
        `SELECT payload_json FROM node_image_revisions WHERE revision_id = ?`,
        parsed.revision_id,
      );
      if (existingRow) {
        const existing = rowToNodeImageRevision(existingRow);
        if (canonicalNodeImageJson(existing) !== canonicalNodeImageJson(parsed))
          throw new EcfError(
            "conflict",
            `node image revision ${parsed.revision_id} is already registered with different content`,
          );
      } else this.insertNodeImageRevisionRow(parsed);
      if (activate)
        this.uow.run(
          `UPDATE node_image_registry_state SET active_revision_id = ?, updated_at = ? WHERE singleton = 1`,
          parsed.revision_id,
          at,
        );
      this.uow.commit();
    } catch (err) {
      this.uow.rollbackQuietly();
      throw err;
    }
    return this.durableNodeImageSnapshot();
  }

  /**
   * Standalone durable activation (D002). Not part of the Store port — current
   * product code only activates via seed or register+activate — but the
   * invariant applies: the target revision must already have a durable row.
   */
  activateNodeImageRevision(revisionId: string, at: Timestamp): NodeImageRegistrySnapshot {
    this.uow.begin();
    try {
      if (!this.nodeImageStateRow()) throw new EcfError("internal", "node image registry is not initialized");
      if (!this.uow.get(`SELECT revision_id FROM node_image_revisions WHERE revision_id = ?`, revisionId))
        throw new EcfError("not_found", `cannot activate unknown node image revision ${revisionId}`);
      this.uow.run(
        `UPDATE node_image_registry_state SET active_revision_id = ?, updated_at = ? WHERE singleton = 1`,
        revisionId,
        at,
      );
      this.uow.commit();
    } catch (err) {
      this.uow.rollbackQuietly();
      throw err;
    }
    return this.durableNodeImageSnapshot();
  }
}
