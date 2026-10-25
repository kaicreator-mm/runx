/**
 * ENV003 control-plane Environment agent registry — FACADE.
 *
 * Dedicated Environment transport and ownership fence. Legacy Job heartbeat /
 * assignment code is neither imported nor mutated. Read-side preflight is
 * diagnostic; ENV002 EnvironmentService/Store remains terminal authority.
 *
 * T11 (#614): the registry is reduced to three coherent responsibilities
 * composed behind this unchanged public facade (AD-6):
 *
 *   command — environment-agent-command-core.ts: the pending intent queue
 *     (prepare/execute), delivery binding, result admission, the bounded
 *     evidence ledger, the CHK002/RES001/RES002 checkpoint command seams and
 *     the E01 Service RUNNING-evidence publisher seam;
 *   presence — environment-agent-presence.ts: the live-agent presence table
 *     (G3 resumeWorker derivation source);
 *   bridge — environment-agent-bridge.ts: the G5/R2 CP↔node checkpoint
 *     command delivery queue.
 *
 * The neutral types and pure helpers live in the leaf
 * environment-agent-registry-core.ts and are re-exported here, so every
 * pre-extraction import path resolves to the SAME bindings (F0 identity).
 * Public method behavior, ordering and refusal taxonomy are unchanged; the
 * modules carry no second state machine.
 */
import type { FastifyInstance } from "fastify";
import { EcfError, IdSchema } from "@ecf/contracts";
import type { AgentTokenPayload } from "@ecf/contracts";
import { V06RunningEvidenceSchema } from "./v06-running-evidence.ts";
import { EnvironmentAgentBridge } from "./environment-agent-bridge.ts";
import { EnvironmentAgentCommandCore } from "./environment-agent-command-core.ts";
import { EnvironmentAgentPresence } from "./environment-agent-presence.ts";
import type {
  EnvironmentAgentCommand,
} from "../../contracts/src/environment-command.ts";
import type { CheckpointSaveCaptureCommand, CheckpointSaveCaptureOrder } from "./checkpoint-save.ts";
import type { CheckpointRestoreInstallCommand, CheckpointRestoreInstallOrder, ResumePrepareOrder } from "./resume-orchestration.ts";
import type { AllocationRef, ExecutionSpec } from "@ecf/contracts";
import type { EnvironmentFence } from "./store/sqlite.ts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";

// F0: single-definition re-exports from the neutral core leaf — the
// pre-extraction import paths (this facade module) keep working unchanged.
export {
  allocationRefFromRecord,
} from "./environment-agent-registry-core.ts";
export type {
  EnvironmentAgentAuthenticator,
  EnvironmentAgentRegistryDeps,
  EnvironmentRegistryEvidence,
  LiveEnvironmentAgentRecord,
  QueueExecuteInput,
  QueuePrepareInput,
} from "./environment-agent-registry-core.ts";
// Back-compat: server.ts pre-extraction imported the evidence schema through
// the lifecycle module; the lifecycle re-export and this direct leaf import
// resolve to the same binding.
export type { V06RunningEvidence } from "./v06-running-evidence.ts";

import type {
  EnvironmentAgentAuthenticator,
  EnvironmentAgentRegistryDeps,
  EnvironmentRegistryEvidence,
  LiveEnvironmentAgentRecord,
  QueueExecuteInput,
  QueuePrepareInput,
} from "./environment-agent-registry-core.ts";

export class EnvironmentAgentRegistry {
  private readonly presence: EnvironmentAgentPresence;
  private readonly command: EnvironmentAgentCommandCore;
  private readonly bridge: EnvironmentAgentBridge;

  constructor(deps: EnvironmentAgentRegistryDeps) {
    this.presence = new EnvironmentAgentPresence(deps.now ?? (() => new Date().toISOString()));
    this.command = new EnvironmentAgentCommandCore(deps, this.presence);
    this.bridge = new EnvironmentAgentBridge({
      presence: this.presence,
      recordEvidence: (kind, commandId, envId, reason) => this.command.recordEvidence(kind, commandId, envId, reason),
    });
  }

  registerV06ServiceRunningPublisher(
    publisher: (proof: unknown, token: AgentTokenPayload) =>
      { state: "READY" | "DENIED"; revision?: number },
  ): void {
    this.command.registerV06ServiceRunningPublisher(publisher);
  }

  publishV06ServiceRunning(
    proof: unknown,
    token: AgentTokenPayload,
  ): { state: "READY" | "DENIED"; revision?: number } {
    if (!this.command.hasV06ServiceRunningPublisher()) return { state: "DENIED" };
    // Prior authenticated poll must have established a live current Agent.
    // K01/ENV002 exact Lease and Service tuple is separately checked by the
    // publisher's acceptV06AuthenticatedServiceRunning implementation. The
    // live-agent gate goes through THIS facade method (the composition/test
    // seam), not the composed presence table directly.
    if (!this.listLiveEnvironmentAgents().some(agent =>
      agent.agent_id === token.agent_id)) return { state: "DENIED" };
    return this.command.publishV06ServiceRunning(proof, token);
  }

  listEvidence(): readonly EnvironmentRegistryEvidence[] { return this.command.listEvidence(); }

  queuePrepare(input: QueuePrepareInput): string {
    return this.command.queuePrepare(input);
  }

  queueExecute(input: QueueExecuteInput): string {
    return this.command.queueExecute(input);
  }

  async poll(raw: unknown, token: AgentTokenPayload): Promise<EnvironmentAgentCommand | null> {
    return this.command.poll(raw, token);
  }

  handleResult(raw: unknown, token: AgentTokenPayload) {
    return this.command.handleResult(raw, token);
  }

  registerRoutes(app: FastifyInstance, authenticate: EnvironmentAgentAuthenticator): void {
    app.post("/v1/agent/environment/poll", async (req) => {
      const token = authenticate(req.headers.authorization);
      const command = await this.poll(req.body, token);
      return { command };
    });
    app.post("/v1/agent/environment/results", async (req) => {
      const token = authenticate(req.headers.authorization);
      return this.handleResult(req.body, token);
    });
    // v0.6 Service health is admitted only from the SAME authenticated ENV003
    // Agent token. Disabled deployments do not expose this ingest endpoint.
    // Invalid proof shapes fail closed without leaking private owner fields.
    if (this.command.hasV06ServiceRunningPublisher()) {
      app.post("/v1/agent/environment/service-running", async (req) => {
        const token = authenticate(req.headers.authorization);
        const parsed = V06RunningEvidenceSchema.safeParse(req.body);
        if (!parsed.success) return { state: "DENIED" as const };
        return this.publishV06ServiceRunning(parsed.data, token);
      });
    }
    // Composition-Completion G4 (#220): the node-facing RT003 revision read.
    // Agent-token authenticated (the same ENV003 authenticator), read-only,
    // returns the durable revision record or a typed not-found — the exact
    // surface the CHK003 restorer's `resolveRuntimeRevision` port consumes.
    // T02 (#605 — F-A05): the token is no longer discarded after
    // authentication — the read authority binds the token to its durable
    // lease/tenant and enforces tenant/visibility/READY/publication BEFORE
    // any store result is returned; every denial is indistinguishable from an
    // absent revision (no private facts leak).
    app.get("/v1/agent/runtime-revisions/:revisionId", async (req) => {
      const token = authenticate(req.headers.authorization);
      const revisionId = IdSchema.safeParse((req.params as { revisionId?: unknown }).revisionId);
      if (!revisionId.success) {
        throw new EcfError("validation", "runtime revision id is invalid");
      }
      const revision = this.command.authorizedRevisionForAgent(revisionId.data, token);
      if (revision == null) {
        throw new EcfError("not_found", `runtime revision ${revisionId.data} is not found`);
      }
      return { revision };
    });
    // Composition-Completion G5 (#220): the node dispatch bridge routes —
    // armed only by the explicit composition call (bridgeNodeCheckpointDispatch);
    // an unbridged registry keeps the process-local owner seams unchanged.
    if (this.bridge.armed) {
      app.post("/v1/agent/environment/checkpoint-commands/poll", async (req) => {
        const token = authenticate(req.headers.authorization);
        return { command: await this.bridge.poll(req.body, token, this.command) };
      });
      app.post("/v1/agent/environment/checkpoint-commands/results", async (req) => {
        const token = authenticate(req.headers.authorization);
        return this.bridge.result(req.body, token);
      });
    }
  }

  // -- Composition-Completion G3 (#220): live agent records --------------------

  /** Live agent records, oldest observation first (additive read side). */
  listLiveEnvironmentAgents(): readonly LiveEnvironmentAgentRecord[] {
    return this.presence.list();
  }

  /**
   * The WIR001-Q6 derivation source: the MOST RECENTLY observed live agent
   * record (deterministic tie-break by agent id). Null when no live record
   * exists — the composition keeps the exact typed
   * `resume_worker_identity_unresolved` refusal in that case.
   */
  latestLiveEnvironmentAgent(): LiveEnvironmentAgentRecord | null {
    return this.presence.latest();
  }

  // -- Composition-Completion G5 (#220): the CP↔node dispatch bridge ------------
  //
  // Arms the bridge module: a dispatched command waits for the owning agent
  // incarnation to poll the bridge route, then resolves with the typed
  // outcome that node submits. Delivery is bounded — a command no live node
  // claims within the timeout resolves with a typed owner refusal (never a
  // hang). The dispatch methods themselves are UNCHANGED: they still deliver
  // exclusively through the registered owner handlers; the bridge is pure
  // composition over those seams.

  bridgeNodeCheckpointDispatch(options: { deliveryTimeoutMs?: number } = {}): void {
    this.bridge.arm(options, this.command);
  }

  // -- CHK002: additive typed checkpoint_save_capture seam ----------------------

  /** One-time registration of the node-side Save-capture delivery handler. */
  registerCheckpointSaveCaptureHandler(
    handler: (command: CheckpointSaveCaptureCommand) => Promise<unknown>,
  ): void {
    this.command.registerCheckpointSaveCaptureHandler(handler);
  }

  /**
   * Validate Save currentness (SAVING authority, active SAVE op, current
   * allocation/owner/op fence) and mint the single typed capture command.
   */
  queueCheckpointSaveCapture(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: CheckpointSaveCaptureOrder;
  }): CheckpointSaveCaptureCommand {
    return this.command.queueCheckpointSaveCapture(input);
  }

  /**
   * Deliver the minted command through the registered handler. Unknown or
   * tampered command identities are refused before any dispatch.
   */
  async dispatchCheckpointSaveCapture(raw: unknown): Promise<unknown> {
    return this.command.dispatchCheckpointSaveCapture(raw);
  }

  /** One-time registration of the node-side release-capture delivery handler. */
  registerReleaseCheckpointCaptureHandler(
    handler: (command: CheckpointSaveCaptureCommand) => Promise<unknown>,
  ): void {
    this.command.registerReleaseCheckpointCaptureHandler(handler);
  }

  /**
   * Validate release currentness (RELEASING authority, active RELEASE op,
   * current allocation/owner/op fence) and mint the single typed capture
   * command for the release-internal Save under the RELEASE op token.
   */
  queueReleaseCheckpointCapture(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: CheckpointSaveCaptureOrder;
  }): CheckpointSaveCaptureCommand {
    return this.command.queueReleaseCheckpointCapture(input);
  }

  /**
   * Deliver the minted release-capture command through the registered
   * handler. Unknown or tampered command identities are refused before any
   * dispatch.
   */
  async dispatchReleaseCheckpointCapture(raw: unknown): Promise<unknown> {
    return this.command.dispatchReleaseCheckpointCapture(raw);
  }

  /** One-time-per-incarnation registration of the node-side resume prepare handler. */
  registerResumePrepareHandler(
    identity: { agent_incarnation_id: string },
    handler: (command: EnvironmentAgentCommand) => Promise<unknown>,
  ): void {
    this.command.registerResumePrepareHandler(identity, handler);
  }

  /**
   * Validate resume currentness (RESUMING authority, active RESUME op, new-
   * generation allocation fence) and mint the single typed prepare command
   * for the fresh generation-(N+1) owner with create-owner input shape.
   */
  queueResumePrepare(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: ResumePrepareOrder;
  }): EnvironmentAgentCommand {
    return this.command.queueResumePrepare(input);
  }

  /**
   * Deliver the minted resume-prepare command through the handler registered
   * for the command's agent incarnation. Unknown or tampered command
   * identities are refused before any dispatch; an unmatched incarnation is
   * refused (never rerouted).
   */
  async dispatchResumePrepare(raw: unknown): Promise<unknown> {
    return this.command.dispatchResumePrepare(raw);
  }

  /** One-time-per-incarnation registration of the node-side restore-install handler. */
  registerCheckpointRestoreInstallHandler(
    identity: { agent_incarnation_id: string },
    handler: (command: CheckpointRestoreInstallCommand) => Promise<unknown>,
  ): void {
    this.command.registerCheckpointRestoreInstallHandler(identity, handler);
  }

  /**
   * Validate resume currentness (RESUMING authority, active RESUME op,
   * new-generation allocation fence) and the PINNED CURRENCY (the order's
   * descriptor must be the environment's current checkpoint reference and the
   * op's pin — a restore order whose checkpoint_id differs is rejected before
   * dispatch; no historical/rollback restore), then mint the single typed
   * restore-install command.
   */
  queueCheckpointRestoreInstall(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: CheckpointRestoreInstallOrder;
  }): CheckpointRestoreInstallCommand {
    return this.command.queueCheckpointRestoreInstall(input);
  }

  /**
   * Deliver the minted restore-install command through the handler registered
   * for the command's agent incarnation. Unknown or tampered command
   * identities are refused before any dispatch; an unmatched incarnation is
   * refused (never rerouted).
   */
  async dispatchCheckpointRestoreInstall(raw: unknown): Promise<unknown> {
    return this.command.dispatchCheckpointRestoreInstall(raw);
  }
}
