/**
 * AGT001 Agent-state manifest store (v0.6.3 A02, Issue #651).
 *
 * Append-only JSONL journal of AgentStateManifestRecords on the NFS root.
 *
 * Single-writer model — no lock file. The writer identity is serialized by the
 * strictly increasing `sequence` chain. Two fences cooperate:
 * - `append()` (explicit sequence) re-reads the durable file first and rejects
 *   any record that does not strictly increase past the durable tail with
 *   MONOTONIC_VIOLATION before a single byte is written — a second writer
 *   claiming an already-taken sequence loses exactly there.
 * - the `record*()` convenience recorders derive their sequence from the
 *   durable tail on every call, so a freshly constructed store (e.g. a resumed
 *   process) advances past prior records instead of colliding with them; two
 *   writers interleaving through them would still keep the chain monotonic,
 *   and a true NFS-side race that lands duplicate sequences is rejected at
 *   load() time.
 *
 * Crash atomicity: one record = one appendFile of `stableStringify(record) +
 * "\n"`. A writer killed mid-append leaves a torn final line; load() reports
 * it (tornTail) and tolerates it, and the next successful append repairs the
 * file by rewriting the valid prefix before appending — the torn bytes are
 * never silently renumbered into a record.
 *
 * fsync note: the default binding uses node:fs/promises appendFile (no fsync).
 * Durability-sensitive deployments inject an `fs` whose appendFile fsyncs;
 * the store itself stays transport-agnostic.
 */
import {
  appendFile as fsAppendFile,
  readFile as fsReadFile,
  rename as fsRename,
  stat as fsStat,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { nowIso, newId, stableStringify } from "@ecf/contracts";
import type { Id, Timestamp } from "@ecf/contracts";
import {
  AGENT_STATE_CONTRACT_VERSION,
  AgentStateContractError,
  AgentStateManifestRecordSchema,
  AgentStateManifestSchema,
  UNKNOWN_ARTIFACT_BYTES,
  UNKNOWN_ARTIFACT_SHA256,
  assertNoKeysInNfsRecord,
  describeManifestTornTail,
  isManifestSequenceMonotonic,
  lastConsistentSnapshot as lastConsistentSnapshotOf,
} from "../../../contracts/src/agent-state.ts";
import type {
  AgentStateCompleteSnapshotRecord,
  AgentStateManifest,
  AgentStateManifestRecord,
  AgentStateSnapshotRecord,
  AgentStateSnapshotStatus,
  TallyAuditRecord,
  TallyResultRecord,
  TallyTaskRecord,
  TallyTaskState,
} from "../../../contracts/src/agent-state.ts";

/** Injectable filesystem surface of the manifest journal. */
export interface AgentStateManifestFs {
  /** Whole-file text read; null when the manifest does not exist yet. */
  readFile(path: string): Promise<string | null>;
  appendFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  writeFile(path: string, data: string): Promise<void>;
  stat(path: string): Promise<{ size: number } | null>;
  unlink(path: string): Promise<void>;
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

const defaultManifestFs: AgentStateManifestFs = {
  readFile: async (path) => {
    try {
      return await fsReadFile(path, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  },
  appendFile: (path, data) => fsAppendFile(path, data, "utf8"),
  rename: (from, to) => fsRename(from, to),
  writeFile: (path, data) => fsWriteFile(path, data, "utf8"),
  stat: async (path) => {
    try {
      return await fsStat(path);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  },
  unlink: (path) => fsUnlink(path),
};

export interface AgentStateManifestStoreOptions {
  manifestPath: string;
  writerId: Id;
  /**
   * Optional envelope session id for load(); individual records always carry
   * their own session_id. When omitted, the envelope derives it from the
   * newest record that carries one.
   */
  sessionId?: Id;
  fs?: AgentStateManifestFs;
  now?: () => Timestamp;
}

export class AgentStateManifestStore {
  private readonly manifestPath: string;
  private readonly writerId: Id;
  private readonly envelopeSessionId?: Id;
  private readonly fs: AgentStateManifestFs;
  private readonly now: () => Timestamp;
  private loadedRecords: AgentStateManifestRecord[] = [];
  private maxSequence = 0;
  private tornTail = false;

  constructor(options: AgentStateManifestStoreOptions) {
    this.manifestPath = options.manifestPath;
    this.writerId = options.writerId;
    this.envelopeSessionId = options.sessionId;
    this.fs = options.fs ?? defaultManifestFs;
    this.now = options.now ?? nowIso;
  }

  /**
   * Read and validate the durable manifest. Torn tails are tolerated and
   * reported (tornTail=true); `strict: true` turns a torn tail into a
   * TORN_TAIL error instead. Corrupt interior lines and non-monotonic
   * sequences are hard errors — never silently repaired.
   */
  async load(options: { strict?: boolean } = {}): Promise<{ manifest: AgentStateManifest; tornTail: boolean }> {
    await this.syncFromDisk();
    if (options.strict === true && this.tornTail) {
      throw new AgentStateContractError("TORN_TAIL", `manifest ${this.manifestPath} ends in a torn (unterminated) line`);
    }
    return { manifest: this.envelope(), tornTail: this.tornTail };
  }

  /**
   * Append a caller-built record carrying an EXPLICIT sequence. This is the
   * single-writer fence: nothing is written when the sequence does not
   * strictly increase past the durable tail.
   */
  async append(record: AgentStateManifestRecord): Promise<void> {
    const parsed = AgentStateManifestRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new AgentStateContractError(
        "SCHEMA_INVALID",
        `manifest record rejected: ${parsed.error.issues[0]?.message ?? "invalid record"}`,
      );
    }
    const valid = parsed.data;
    assertNoKeysInNfsRecord(valid);
    await this.syncFromDisk();
    if (valid.sequence <= this.maxSequence) {
      throw new AgentStateContractError(
        "MONOTONIC_VIOLATION",
        `manifest sequence ${valid.sequence} does not strictly increase past ${this.maxSequence}; nothing was written`,
      );
    }
    await this.writeRecord(valid);
  }

  // -------------------------------------------------------------------------
  // Convenience recorders — sequence is derived from the durable tail on
  // every call, so a fresh (resumed) store continues the chain instead of
  // colliding with records it has never seen.
  // -------------------------------------------------------------------------

  async recordSnapshot(input: {
    session_id: Id;
    status: AgentStateSnapshotStatus;
    snapshot_id?: Id;
    artifact_path?: string;
    artifact_sha256?: string;
    artifact_bytes?: number;
    started_at?: Timestamp;
  }): Promise<AgentStateSnapshotRecord> {
    const sequence = await this.nextSequence();
    const complete = input.status === "COMPLETE";
    const record: AgentStateSnapshotRecord = {
      kind: "snapshot",
      snapshot_id: input.snapshot_id ?? newId("snap"),
      session_id: input.session_id,
      sequence,
      status: input.status,
      artifact_path: input.artifact_path,
      artifact_sha256: input.artifact_sha256 ?? UNKNOWN_ARTIFACT_SHA256,
      artifact_bytes: input.artifact_bytes ?? UNKNOWN_ARTIFACT_BYTES,
      started_at: input.started_at ?? this.now(),
      completed_at: complete ? this.now() : null,
      writer_id: this.writerId,
    };
    return this.appendAssumingFresh(record);
  }

  recordSnapshotIncomplete(input: { session_id: Id; started_at?: Timestamp }): Promise<AgentStateSnapshotRecord> {
    return this.recordSnapshot({ ...input, status: "INCOMPLETE" });
  }

  /** Same snapshot_id as the paired INCOMPLETE record, one sequence higher. */
  recordSnapshotComplete(input: {
    session_id: Id;
    snapshot_id: Id;
    artifact_path: string;
    artifact_sha256: string;
    artifact_bytes: number;
    started_at?: Timestamp;
  }): Promise<AgentStateSnapshotRecord> {
    return this.recordSnapshot({ ...input, status: "COMPLETE" });
  }

  async recordTask(input: { session_id: Id; task_id: Id; task_state: TallyTaskState }): Promise<TallyTaskRecord> {
    const sequence = await this.nextSequence();
    const record: TallyTaskRecord = {
      kind: "task",
      sequence,
      task_id: input.task_id,
      session_id: input.session_id,
      task_state: input.task_state,
      updated_at: this.now(),
    };
    return this.appendAssumingFresh(record);
  }

  async recordResult(input: {
    session_id: Id;
    task_id: Id;
    result_sha256: string;
    result_bytes: number;
  }): Promise<TallyResultRecord> {
    const sequence = await this.nextSequence();
    const record: TallyResultRecord = {
      kind: "result",
      sequence,
      task_id: input.task_id,
      session_id: input.session_id,
      result_sha256: input.result_sha256,
      result_bytes: input.result_bytes,
      recorded_at: this.now(),
    };
    return this.appendAssumingFresh(record);
  }

  async recordAudit(input: { actor: Id; action: Id; detail?: unknown }): Promise<TallyAuditRecord> {
    const sequence = await this.nextSequence();
    const record: TallyAuditRecord = {
      kind: "audit",
      sequence,
      actor: input.actor,
      action: input.action,
      at: this.now(),
      detail: input.detail,
    };
    return this.appendAssumingFresh(record);
  }

  // -------------------------------------------------------------------------
  // Readers — reflect the last sync (load or the most recent append).
  // -------------------------------------------------------------------------

  records(): readonly AgentStateManifestRecord[] {
    return [...this.loadedRecords];
  }

  lastConsistentSnapshot(): AgentStateCompleteSnapshotRecord | null {
    return lastConsistentSnapshotOf(this.loadedRecords);
  }

  // -------------------------------------------------------------------------

  /** Re-read the durable file; the append path calls this before every write. */
  private async syncFromDisk(): Promise<void> {
    const text = await this.fs.readFile(this.manifestPath);
    if (text == null) {
      this.loadedRecords = [];
      this.maxSequence = 0;
      this.tornTail = false;
      return;
    }
    const { lines, tornTail } = describeManifestTornTail(text);
    const durable = lines.map((line, index) => this.parseRecord(line, index + 1));
    if (!isManifestSequenceMonotonic(durable)) {
      throw new AgentStateContractError(
        "MONOTONIC_VIOLATION",
        `manifest ${this.manifestPath} has a non-monotonic sequence chain`,
      );
    }
    this.loadedRecords = durable;
    this.maxSequence = durable.length > 0 ? (durable[durable.length - 1]?.sequence ?? 0) : 0;
    this.tornTail = tornTail;
  }

  /** Durable max + 1; call sites must use the value immediately (no awaits between). */
  private async nextSequence(): Promise<number> {
    await this.syncFromDisk();
    return this.maxSequence + 1;
  }

  /** Validate + screen a recorder-built record and write it without re-syncing. */
  private async appendAssumingFresh<K extends AgentStateManifestRecord["kind"]>(
    record: Extract<AgentStateManifestRecord, { kind: K }>,
  ): Promise<Extract<AgentStateManifestRecord, { kind: K }>> {
    const parsed = AgentStateManifestRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new AgentStateContractError(
        "SCHEMA_INVALID",
        `manifest record rejected: ${parsed.error.issues[0]?.message ?? "invalid record"}`,
      );
    }
    const valid = parsed.data as Extract<AgentStateManifestRecord, { kind: K }>;
    assertNoKeysInNfsRecord(valid);
    await this.writeRecord(valid);
    return valid;
  }

  /** Torn-tail repair + exactly one JSONL line; memory state is updated after. */
  private async writeRecord(valid: AgentStateManifestRecord): Promise<void> {
    if (this.tornTail) await this.repairTornTail();
    await this.fs.appendFile(this.manifestPath, `${stableStringify(valid)}\n`);
    this.loadedRecords.push(valid);
    this.maxSequence = valid.sequence;
    this.tornTail = false;
  }

  private parseRecord(line: string, lineNumber: number): AgentStateManifestRecord {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (error) {
      throw new AgentStateContractError(
        "SCHEMA_INVALID",
        `manifest line ${lineNumber} is not valid JSON: ${(error as Error).message}`,
      );
    }
    const parsed = AgentStateManifestRecordSchema.safeParse(json);
    if (!parsed.success) {
      throw new AgentStateContractError(
        "SCHEMA_INVALID",
        `manifest line ${lineNumber} rejected: ${parsed.error.issues[0]?.message ?? "invalid record"}`,
      );
    }
    return parsed.data;
  }

  /** Rewrite the valid prefix, dropping the torn tail bytes. */
  private async repairTornTail(): Promise<void> {
    const prefix = this.loadedRecords.map((record) => `${stableStringify(record)}\n`).join("");
    await this.fs.writeFile(this.manifestPath, prefix);
    this.tornTail = false;
  }

  private envelope(): AgentStateManifest {
    let derived = this.envelopeSessionId;
    if (derived == null) {
      for (let i = this.loadedRecords.length - 1; i >= 0; i -= 1) {
        const record = this.loadedRecords[i];
        if (record != null && "session_id" in record) {
          derived = record.session_id;
          break;
        }
      }
    }
    return AgentStateManifestSchema.parse({
      contract_version: AGENT_STATE_CONTRACT_VERSION,
      session_id: derived ?? "unbound-session",
      records: this.loadedRecords,
    });
  }
}
