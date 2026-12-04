import { retireManagementProcess, type ManagementRetirementState } from "./work-management-retirement.js";
import { callManagementRpc, type ManagementRpcState } from "./work-management-rpc.js";
import type { Tracer } from "@open-managed-agents/observability";
import { traceSandboxOperation } from "@open-managed-agents/session-runtime";
import { observeWorkOperation, type WorkOperationObservation } from "./work-operation-observation.js";
import { createDispatchedManagedEnvironmentWorker, WorkDispatchRejectedError, type ManagedEnvironmentWorker } from "@open-managed-agents/managed-runtime-host";
import type { SandboxManagedProcessHandle } from "@open-managed-agents/sandbox";
import { toPolledEnvironmentWorkResponse } from "@open-managed-agents/managed-agents-api";
import type { EnvironmentWorkApplicationPort } from "@open-managed-agents/managed-agents-application";
import { SqlSessionSource, SqlSessionEnvironmentSource } from "@open-managed-agents/managed-agents-adapters-sql";
import { sessionExecutionPlacement } from "@open-managed-agents/domain/environment-work";
import { parseInstalledHarnesses } from "@open-managed-agents/acp-runtime/installed-harnesses";
import { workIdleExitMs } from "@open-managed-agents/acp-runtime/work-idle-exit";
import { managedMcpProxyFromWorkEnvironment } from "@open-managed-agents/acp-runtime/sandbox-agent";
import { clearEnvironmentWorkToken, environmentWorkSandboxTokenRef } from "@open-managed-agents/sandbox-gateway-sql";
import { sandboxTokenSha256 } from "@open-managed-agents/sandbox-gateway";
import type { EnvironmentWorkStore } from "@open-managed-agents/environment-work-store";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { NodeConfig } from "../config.js";
import type { NodeSessionSandboxes } from "./node-session-sandbox.js";
import type { createNodeManagedAcpCapabilities } from "./node-managed-acp-capability.js";

/** Bounds one dispatch from reservation to the sandbox worker's ACK. It is
 * also the retry delay after a failed dispatch (the dispatcher never ACKs or
 * stops on failure), and must stay below the 90s Work heartbeat TTL. */
export const WORK_RESERVATION_RECLAIM_MS = 60_000;
const WORK_HEARTBEAT_TTL_MS = 90_000;
/** Whether two gateway base URLs name the same origin and path, spelled
 * alike or not (case, default port, trailing slash); undefined when either
 * does not parse. */
export function sameGatewayOrigin(a: string, b: string): boolean | undefined {
  try {
    const [x, y] = [new URL(a), new URL(b)];
    const path = (u: URL) => u.pathname.replace(/\/+$/u, "");
    return x.origin === y.origin && path(x) === path(y);
  } catch { return undefined; }
}

/** How long a Work sealed for another gateway origin is left for a host
 * that still serves it (a rolling PUBLIC_BASE_URL change): after this, no
 * host is expected to, and it is stopped. */
export const WORK_ORIGIN_GRACE_MS = 600_000;

export function workOriginGraceMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return WORK_ORIGIN_GRACE_MS;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError("OPENMA_WORK_ORIGIN_GRACE_MS must be a positive integer of milliseconds");
  return ms;
}

/** What this host does with a Work sealed for `sealedOrigin`: run it (the
 * same origin), skip it for a host that still serves the old origin (only
 * within the grace after the Work was queued), or stop it (the grace ran
 * out, or the sealed origin does not parse: no host can ever run it). A
 * stopped Work's pending input is queued again as new Work, sealed for the
 * current origin, by the scheduling recovery. */
export function workOriginDecision(input: { sealedOrigin: string; origin: string; createdAt: string; now: number; graceMs: number }):
  | { type: "run" } | { type: "skip" } | { type: "stop"; reason: "gateway_origin_invalid" | "gateway_origin_expired" } {
  const same = sameGatewayOrigin(input.sealedOrigin, input.origin);
  if (same === undefined) return { type: "stop", reason: "gateway_origin_invalid" };
  if (same) return { type: "run" };
  const queued = Date.parse(input.createdAt);
  // A queue time that does not parse cannot prove the Work is young.
  if (!Number.isFinite(queued) || input.now - queued >= input.graceMs) return { type: "stop", reason: "gateway_origin_expired" };
  return { type: "skip" };
}

function reservationReclaimMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return WORK_RESERVATION_RECLAIM_MS;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms >= WORK_HEARTBEAT_TTL_MS) {
    throw new TypeError("OPENMA_WORK_RESERVATION_RECLAIM_MS must be a positive integer below the 90000ms Work heartbeat TTL");
  }
  return ms;
}

/** After a runner ended its Work on OPENMA_WORK_IDLE_EXIT_MS: pause the
 * Session's sandbox (snapshot, then the provider's pause), so it holds no pod
 * until the next input's Work opens and resumes it. Only for an idle exit:
 * a Work's end is one only when the Session has been quiet (no event) for
 * most of the idle window; an interrupt, a failure or a lost lease ends a
 * Work seconds after its last event, and its sandbox stays up for the next
 * input. Skipped too when the Session has live Work again (that Work opens
 * the sandbox itself) or is archived (its release owns the sandbox). The core
 * pauses only a running record. */
/** paused, skipped, or ask again in inMs (the Session not yet quiet for
 * the idle window). */
export type IdlePauseOutcome = "paused" | "skipped" | { type: "later"; inMs: number };

export async function pauseIdleWorkSandbox(input: {
  sql: SqlClient;
  sessions: Pick<SqlSessionSource, "find">;
  environments: Pick<SqlSessionEnvironmentSource, "find">;
  sandboxes: Pick<NodeSessionSandboxes, "idlePauseSession">;
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  /** OPENMA_WORK_IDLE_EXIT_MS. */
  idleExitMs: number;
  now?: number;
}): Promise<IdlePauseOutcome> {
  // A stopping Work is live only while its lease holds (a runner may still
  // be finishing its turn); one past its lease has no runner left. An
  // interrupted Work stays stopping after its runner settled and went.
  const live = await input.sql.prepare(
    "SELECT 1 AS live FROM managed_environment_work WHERE workspace_id = ? AND session_id = ? AND (state IN ('queued', 'starting', 'active') OR (state = 'stopping' AND claim_at + heartbeat_ttl_seconds * 1000 > ?)) LIMIT 1"
  ).bind(input.workspaceId, input.sessionId, input.now ?? Date.now()).first<{ live: number }>();
  if (live) return "skipped";
  const last = await input.sql.prepare(
    "SELECT MAX(processed_at) AS last FROM managed_session_events WHERE workspace_id = ? AND session_id = ?"
  ).bind(input.workspaceId, input.sessionId).first<{ last: number | string | null }>();
  const lastAt = last?.last == null ? Number.NaN : Number(last.last);
  if (!Number.isFinite(lastAt)) return "skipped";
  const quietFor = (input.now ?? Date.now()) - lastAt;
  // Ended right after activity (an interrupt, a failure): not now, but once
  // the Session has been quiet for the idle window, no runner being left to
  // exit on idle.
  if (quietFor < input.idleExitMs * 0.8) return { type: "later", inMs: Math.max(1_000, input.idleExitMs - quietFor) };
  const session = await input.sessions.find({ workspaceId: input.workspaceId, sessionId: input.sessionId });
  const environment = await input.environments.find({ workspaceId: input.workspaceId, environmentId: input.environmentId });
  if (!session || session.archivedAt !== null || !environment || environment.archivedAt !== null) return "skipped";
  // The core logs sandbox_idle_paused when it pauses.
  return input.sandboxes.idlePauseSession({ workspaceId: input.workspaceId, session, environment });
}

/** Node installs the existing unacknowledged-Work dispatcher. SQL discovers
 * environments only; the application's atomic claim remains the sole scheduler
 * authority. Native launch owns no heartbeat and never ACKs on the host. */
export function createNodeEnvironmentWorkWorker(input: {
  sql: SqlClient;
  config: NodeConfig;
  work: EnvironmentWorkStore;
  application(workspaceId: string): EnvironmentWorkApplicationPort;
  recovery?: { recoverSchedulingPage(input: { limit: number; after?: { workspaceId: string; sessionId: string }; onError(error: unknown): void }): Promise<{ next: { workspaceId: string; sessionId: string } | null }> };
  sandboxes: NodeSessionSandboxes;
  capabilities: ReturnType<typeof createNodeManagedAcpCapabilities>;
  onError(error: unknown): void;
  observe?(event: WorkOperationObservation): void;
  tracer?: Tracer;
}) {
  const env = input.config.sandbox.environment;
  const command = env.OPENMA_WORK_RUNNER_COMMAND;
  parseInstalledHarnesses(env.OPENMA_ACP_HARNESSES);
  const args: unknown = JSON.parse(env.OPENMA_WORK_RUNNER_ARGS ?? "[]");
  if (!Array.isArray(args) || args.some(a => typeof a !== "string" || a.includes("\0"))) throw new TypeError("OPENMA_WORK_RUNNER_ARGS must be string argv");
  if (command !== undefined && (!command.startsWith("/") || command.includes("\0"))) throw new TypeError("OPENMA_WORK_RUNNER_COMMAND must be absolute and non-NUL");
  if (env.SANDBOX_PROVIDER === "e2b" && command !== undefined && (
    command !== "/usr/local/bin/node" || args.length !== 1 || args[0] !== "/opt/oma-managed/worker/node-e2b-work-item-cli.js"
  )) throw new TypeError("A trusted E2B worker requires the fixed preinstalled command and argv");
  const origin = input.config.http.publicBaseUrl;
  const reclaimOlderThanMs = reservationReclaimMs(env.OPENMA_WORK_RESERVATION_RECLAIM_MS);
  const originGraceMs = workOriginGraceMs(env.OPENMA_WORK_ORIGIN_GRACE_MS);
  // Runners end their Work after this long idle; the host then pauses the
  // Session's sandbox (below). Unset: runners stay resident, as upstream.
  const idleExitMs = workIdleExitMs(env.OPENMA_WORK_IDLE_EXIT_MS);
  const controller = new AbortController();
  const workers = new Map<string, { worker: ManagedEnvironmentWorker; completed: Promise<void> }>();
  // Management handles only, never ownership/lease state. SQL remains authority.
  type ManagedProcess = ManagementRpcState & ManagementRetirementState & { observation: Omit<WorkOperationObservation, "operation" | "status" | "durationMs">; slot: string; handle: SandboxManagedProcessHandle; current(): Promise<boolean>; renew?(): Promise<void>; renewal?: Promise<void>; takeover?: { authorize(): Promise<boolean> }; suspend?(): Promise<IdlePauseOutcome> };
  const processes = new Map<string, ManagedProcess>();
  // A failed/unconfirmed retirement blocks a second native worker, while the
  // sandbox lookup/reconnect itself remains free to proceed through open().
  const cleanupBlocked = new Set<string>();
  /** Single-flight exact-handle retirements in progress (sweeper, takeover, stop). */
  const retiring = new Map<string, Promise<void>>();
  /** Idle pauses in progress, awaited on stop. */
  const suspending = new Set<Promise<void>>();
  /** After a retired runner whose Work ended: pause the Session's sandbox
   * when nothing else wants it (no live Work for the Session, no other
   * process in its slot). Under the slot's handoff, so a dispatch for new
   * input opens (and resumes) only after the pause settles. The core's
   * idlePause itself refuses a record that is no longer running. */
  function suspendAfterRetire(process: ManagedProcess, key: string): void {
    if (process.suspend === undefined) return;
    const suspend = process.suspend;
    const pending = handoff(process.slot, async () => {
      if (controller.signal.aborted || [...processes].some(([other, entry]) => other !== key && entry.slot === process.slot)) return;
      const outcome = await suspend();
      // Not quiet long enough yet (the Work ended right after activity): ask
      // again once the idle window has passed. New Work by then makes it a skip.
      if (typeof outcome === "object" && !controller.signal.aborted) {
        const timer = setTimeout(() => { pauseLater.delete(timer); suspendAfterRetire(process, key); }, outcome.inMs);
        timer.unref?.();
        pauseLater.add(timer);
      }
    }).catch(error => { if (!controller.signal.aborted) input.onError(error); });
    suspending.add(pending);
    void pending.finally(() => suspending.delete(pending));
  }
  /** Deferred idle pauses, cleared on stop. */
  const pauseLater = new Set<ReturnType<typeof setTimeout>>();
  const diagnosticRuntimeId = (sandbox: { runtimeHandle?: () => { runtimeId: string } }) => {
    try { return sandbox.runtimeHandle?.().runtimeId; } catch { return undefined; }
  };
  // The Port has no cancellation signal. Bound our wait, NOT the native call:
  // retain an unresolved exact-handle RPC and never start a concurrent duplicate.
  async function processCall<T>(process: ManagedProcess, op: string, action: () => Promise<T>, requesting?: { workId: string; generation: number }): Promise<T> {
    return callManagementRpc(process, op, action, management => {
      try { input.observe?.({ ...process.observation, processId: process.handle.id,
        requestingWorkId: requesting?.workId, requestingGeneration: requesting?.generation,
        operation: `management.${op}`, status: management.phase === "completed" ? "completed" : management.phase === "started" ? "started" : "failed",
        durationMs: management.elapsedMs, management }); } catch { /* Diagnostics only. */ }
    });
  }
  // Provider renewal is independent of exact-process cleanup. A stuck renewal
  // must not block a lost claim's SIGTERM, nor be mistaken for cancellation.
  async function renew(process: ManagedProcess): Promise<void> {
    if (process.renew === undefined) return;
    if (process.renewal === undefined) {
      const pending = Promise.resolve().then(() => process.renew!());
      process.renewal = pending;
      void pending.finally(() => { if (process.renewal === pending) process.renewal = undefined; }).catch(() => {});
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([process.renewal, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Provider renewal wait timed out; native outcome remains pending")), 1_000);
      })]);
    } finally { if (timeout !== undefined) clearTimeout(timeout); }
  }
  // Serialize local handle cleanup and registration, not ownership. The sandbox
  // OS lock remains the exclusion boundary across hosts/restarts.
  const handoffs = new Map<string, Promise<void>>();
  async function handoff(slot: string, action: () => Promise<void>) {
    const previous = handoffs.get(slot) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    handoffs.set(slot, next);
    try { await next; } finally { if (handoffs.get(slot) === next) handoffs.delete(slot); }
  }
  async function retire(key: string, requesting?: { workId: string; generation: number }) {
    const process = processes.get(key);
    if (!process) return;
    const pending = retiring.get(key);
    if (pending) return pending;
    const attempt = (async () => {
      try {
        await retireManagementProcess(process, (op, action) => processCall(process, op, action, requesting));
        cleanupBlocked.delete(key);
        if (processes.get(key) === process) processes.delete(key);
      } catch (error) {
        cleanupBlocked.add(key);
        throw error;
      }
    })();
    retiring.set(key, attempt);
    try { await attempt; } finally { if (retiring.get(key) === attempt) retiring.delete(key); }
  }
  /** Launch fence, after the sandbox is already open (never gating lookup or
   * attach): wait for this slot's in-progress retirements, then the new
   * legitimate claim continues each failed/unconfirmed exact-handle
   * retirement itself (its handoff refreshed the takeover authority). Launch
   * is refused while any exit stays unconfirmed. */
  async function assertSlotCleanupResolved(slot: string, requesting: { workId: string; generation: number }) {
    const inSlot = (key: string) => processes.get(key)?.slot === slot;
    await Promise.allSettled([...retiring].filter(([key]) => inSlot(key)).map(([, attempt]) => attempt));
    for (const key of [...cleanupBlocked].filter(inSlot)) await retire(key, requesting).catch(() => {});
    if ([...cleanupBlocked].some(inSlot)) {
      throw new Error("Previous management worker cleanup is unresolved");
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  let draining: Promise<void> | undefined;
  let started = false;
  const sessions = new SqlSessionSource(input.sql);
  const environments = new SqlSessionEnvironmentSource(input.sql);

  let recoveryAfter: { workspaceId: string; sessionId: string } | undefined;
  let recoverAfterMs = 0;
  const tick = () => draining ??= (async () => {
    if (controller.signal.aborted) return;
    if (input.recovery && Date.now() >= recoverAfterMs) {
      recoverAfterMs = Date.now() + 30_000;
      const page = await input.recovery.recoverSchedulingPage({ limit: 20, after: recoveryAfter, onError: error => input.onError(error) });
      recoveryAfter = page.next ?? undefined;
    }
    if (command === undefined || origin === undefined) return;
    // The sweeper never holds a slot's handoff while it waits on kill/status
    // RPCs, so a dispatch's lookup/open is never queued behind dead-handle
    // cleanup; cleanupBlocked still fences the next native launch. A slot a
    // dispatch currently owns is left to the next tick.
    await Promise.all([...processes].map(([key, process]) => (async () => {
      if (handoffs.has(process.slot) || processes.get(key) !== process) return;
      if (!await processCall(process, "current", () => process.current())) {
        await retire(key);
        suspendAfterRetire(process, key);
      } else await renew(process);
    })().catch(error => { if (!controller.signal.aborted) input.onError(error); })));
    const rows = await input.sql.prepare(
      "SELECT DISTINCT workspace_id, environment_id FROM managed_environment_work WHERE state IN ('queued', 'starting', 'active')"
    ).all<{ workspace_id: string; environment_id: string }>();
    for (const row of rows.results ?? []) {
      controller.signal.throwIfAborted();
      const scope = { workspaceId: row.workspace_id, environmentId: row.environment_id };
      const environment = await environments.find(scope);
      // Self-hosted environments keep their external worker; no local takeover.
      if (!environment || environment.archivedAt !== null || environment.config.type !== "cloud") continue;
      const key = JSON.stringify([scope.workspaceId, scope.environmentId]);
      if (!workers.has(key)) {
        const app = input.application(scope.workspaceId);
        const worker = createDispatchedManagedEnvironmentWorker({
          workspaceId: scope.workspaceId, environmentId: scope.environmentId,
          environmentKey: "internal-application-port", workerId: input.config.execution.ownerId,
          maxWorkItemsPerDrain: 8, fallbackPollIntervalMs: 1_000,
          // An unacknowledged reservation must outlive sandbox open + restore +
          // native start + the worker's ACK, or another replica's poll reclaims
          // it mid-launch (the 5s default double-claims multi-replica Node).
          reclaimOlderThanMs,
          client: {
            baseURL: origin,
            beta: { webhooks: { unwrap() { throw new Error("Node uses durable poll discovery"); } } },
            withOptions: () => ({ beta: { environments: { work: {
              poll: async (environmentId, query) => {
                const result = await app.pollEnvironmentWork({ environmentId, blockMilliseconds: 0, workerId: query["Anthropic-Worker-ID"], reclaimOlderThanMilliseconds: query.reclaim_older_than_ms });
                return result.type === "work" ? toPolledEnvironmentWorkResponse(result.work) : null;
              },
              stop: async (workId, query) => app.stopEnvironmentWork({ workId, environmentId: query.environment_id, force: query.force }),
            } } } }),
          },
          onError: error => input.onError(error),
          dispatch: {
            descriptor: () => ({ provider: "node", version: "1", strategy: "poll_unacked_then_dispatch" }),
            async dispatch({ work, signal }) {
              const delivery = { ...scope, workId: work.id, sessionId: work.data.id };
              return traceSandboxOperation(input.tracer, "work.dispatch", { "session.id": delivery.sessionId, "work.id": delivery.workId }, async dispatchSpan => {
                const capability = managedMcpProxyFromWorkEnvironment({ ANTHROPIC_BASE_URL: origin, ANTHROPIC_WORK_SECRET: work.secret ?? undefined });
                const stored = await input.work.find(delivery);
                if (!capability || !stored?.claim || stored.work.environmentId !== scope.environmentId || stored.secret.sessionsToken !== capability.sessionsToken) throw new Error("Work delivery rejected");
                // A Work secret sealed for another origin (PUBLIC_BASE_URL changed
                // since it was queued, or this replica is not yet rolled) cannot
                // be dispatched by this host; one with that origin may, for the
                // length of a rollout. After that, or when the sealed origin does
                // not parse, no host can: the Work is stopped.
                const decision = workOriginDecision({ sealedOrigin: capability.gatewayBaseUrl, origin, createdAt: stored.work.createdAt, now: Date.now(), graceMs: originGraceMs });
                if (decision.type === "skip") throw new WorkDispatchRejectedError("gateway_origin_changed");
                if (decision.type === "stop") throw new WorkDispatchRejectedError(decision.reason, { stop: true });
                const generation = stored.claim.generation;
                dispatchSpan.setAttribute("execution.generation", generation);
                const observed = <T>(operation: string, run: () => Promise<T>) => traceSandboxOperation(input.tracer, `work.dispatch.${operation}`, {
                  "session.id": delivery.sessionId, "work.id": delivery.workId, "execution.generation": generation,
                }, async () => observeWorkOperation(input.observe, { ...delivery, generation }, operation, run));
                let holderHash: string | undefined;
                const current = async (includeStopping = false) => {
                  const row = await input.work.find(delivery);
                  return !signal.aborted && row?.claim?.generation === generation && row.claim.workerId === stored.claim!.workerId && row.secret.sessionsToken === capability.sessionsToken
                    && row.work.data.type === "session" && row.work.data.id === delivery.sessionId
                    && (includeStopping ? ["queued", "starting", "active", "stopping"] : ["queued", "starting", "active"]).includes(row.work.state)
                    && Date.parse(row.claim.claimedAt) + row.heartbeatTtlSeconds * 1000 > Date.now();
                };
                // Stop-requested is a finalization window only while this exact
                // claim's SQL lease remains valid. Never extend the SQL lease here.
                const owned = async () => {
                  if (!await current(true)) return false;
                  if (holderHash === undefined) return true; // bootstrap has not issued its holder yet
                  // Reuse the existing holder row. Unlike gateway access, provider
                  // maintenance also covers the still-leased stopping window.
                  const holder = await input.sql.prepare(
                    "SELECT sandbox_token_hashes FROM managed_environment_work WHERE workspace_id = ? AND environment_id = ? AND id = ? AND session_id = ? AND claim_generation = ? AND claim_at + heartbeat_ttl_seconds * 1000 > ? AND state IN ('queued', 'starting', 'active', 'stopping')"
                  ).bind(scope.workspaceId, scope.environmentId, work.id, delivery.sessionId, generation, Date.now()).first<{ sandbox_token_hashes: string | null }>();
                  const hashes: unknown = JSON.parse(holder?.sandbox_token_hashes ?? "[]");
                  return Array.isArray(hashes) && hashes.some(entry => entry?.h === holderHash && entry?.s === "all");
                };
                const session = await sessions.find(delivery);
                const pinnedEnvironment = await environments.find(scope);
                if (!await current()) throw new Error("Work Session unavailable");
                // Gone for good: an archived or missing Session or Environment.
                if (!session || session.archivedAt !== null || session.environmentId !== scope.environmentId || !pinnedEnvironment || pinnedEnvironment.archivedAt !== null) throw new WorkDispatchRejectedError("session_unavailable", { stop: true, message: "Work Session unavailable" });
                const selection = sessionExecutionPlacement(pinnedEnvironment, session);
                if (selection.authority !== "environment_work" || selection.harnessPlacement !== "in_sandbox") throw new Error("Work placement rejected");
                const slot = JSON.stringify([scope.workspaceId, delivery.sessionId]);
                await handoff(slot, async () => {
                  if (controller.signal.aborted || !await current()) throw new Error("Work claim lost before handoff");
                  for (const process of processes.values()) if (process.slot === slot) {
                    // The exact target/pending RPC stays; a new legitimate claim
                    // supplies fresh cleanup authority instead of inheriting a closure.
                    if (process.takeover) process.takeover.authorize = current;
                  }
                  // Reconnect must enter the unified openSandbox path without
                  // waiting for synchronous cleanup of an old handle. The
                  // periodic sweeper owns liveness/retirement of orphaned
                  // processes; a pending kill/status RPC must never gate lookup,
                  // attach, or allocation of the replacement runtime.
                  const claim = { ...delivery, generation };
                  const sandbox = input.sandboxes.build({ workspaceId: scope.workspaceId, session, environment: pinnedEnvironment,
                    workAuthority: { attempt: environmentWorkSandboxTokenRef(claim), isCurrent: owned, holderHash: () => holderHash, token: physical => input.capabilities.issueWork(claim, session.agent.openma?.harness, physical) },
                  });
                  await observed("sandbox-open", () => sandbox.open());
                  if (!await current()) throw new Error("Work claim lost before bootstrap");
                  const token = await observed("sandbox-token", () => sandbox.workToken());
                  holderHash = (await sandboxTokenSha256(token)) ?? undefined;
                  if (holderHash === undefined || !await owned()) throw new Error("Work sandbox holder lost before launch");
                  // Strict canonical workspace/native-state restore before any
                  // management worker can bootstrap. Exact attaches are never
                  // overwritten, and a failed restore never launches a model.
                  try {
                    await observed("checkpoint-restore", () => input.sandboxes.restoreWorkCheckpoint(sandbox, environmentWorkSandboxTokenRef(claim)));
                    if (!await owned()) throw new Error("Work claim lost during checkpoint restore");
                  } catch (error) {
                    // Never let the next dispatcher attach a partially restored
                    // runtime as though it were a completed initialization.
                    // failExecution already refuses release after authority loss.
                    await sandbox.failExecution();
                    throw error;
                  }
                  let prepared: Awaited<ReturnType<typeof sandbox.prepareWorkEnvironment>>;
                  try {
                    prepared = await observed("environment-prepare", () => sandbox.prepareWorkEnvironment({ installedHarnesses: env.OPENMA_ACP_HARNESSES, pipIndexUrl: env.SANDBOX_PIP_INDEX_URL }));
                    if (!prepared) throw new Error("Work Environment has no prepared ACP launcher");
                  } catch (error) {
                    // A rejected or unprepared Environment must not leave the
                    // issued Work token attached to a queued claim. Release
                    // the failed execution through the sandbox authority so
                    // the next scheduler pass can retry cleanly.
                    await sandbox.failExecution().catch(() => {});
                    if (holderHash !== undefined) {
                      await clearEnvironmentWorkToken(input.sql, claim, holderHash).catch(() => {});
                    }
                    throw error;
                  }
                  // The harness runs in the sandbox, so its file resources go in
                  // here; each one that cannot be placed becomes a Session
                  // warning (placeWorkFiles), and the run goes on without it.
                  await observed("session-files", () => sandbox.placeWorkFiles());
                  const { harness, inventory: launchInventory } = prepared;
                  if (!await owned()) throw new Error("Work claim lost during Environment setup");
                  await assertSlotCleanupResolved(slot, { workId: work.id, generation });
                  const spec = { command, args: args as string[], env: {
                    ANTHROPIC_BASE_URL: origin, ANTHROPIC_ENVIRONMENT_ID: scope.environmentId,
                    ANTHROPIC_SESSION_ID: session.id, ANTHROPIC_WORK_ID: work.id, ANTHROPIC_WORK_SECRET: work.secret!,
                    OPENMA_WORKSPACE_ID: scope.workspaceId, OPENMA_SANDBOX_TOKEN: token,
                    OPENMA_HARNESS_ID: harness.id, OPENMA_HARNESS_VERSION: harness.version,
                    OPENMA_ACP_HARNESSES: launchInventory,
                    ...(idleExitMs === undefined ? {} : { OPENMA_WORK_IDLE_EXIT_MS: String(idleExitMs) }),
                  } };
                  let handle: SandboxManagedProcessHandle;
                  try { handle = await observed("native-start", () => sandbox.startManagedProcess(spec)); }
                  catch (error) {
                    if ((error as {outcome?: string}).outcome !== "rejected" || (error as Error).message !== "management worker busy") throw error;
                    const recovered = await sandbox.recoverManagedProcessSlot();
                    const identity = recovered.locator.identity;
                    const obsolete = async () => {
                      const old = await input.work.find({...scope, workId: identity.workId});
                      if (!old || old.work.data.type !== "session" || old.work.data.id !== delivery.sessionId || !old.claim) throw new Error("Management identity cannot be verified");
                      const expected = environmentWorkSandboxTokenRef({...scope, sessionId: delivery.sessionId, workId: identity.workId, generation: old.claim.generation});
                      const locatedGeneration = Number(identity.attemptId.split(":").at(-1));
                      const located = environmentWorkSandboxTokenRef({...scope, sessionId: delivery.sessionId, workId: identity.workId, generation: locatedGeneration});
                      if (!Number.isSafeInteger(locatedGeneration) || locatedGeneration < 1 || located.attemptId !== identity.attemptId || locatedGeneration > old.claim.generation) throw new Error("Unrecognized management attempt identity");
                      return locatedGeneration < old.claim.generation || expected.attemptId === identity.attemptId && (!["queued", "starting", "active", "stopping"].includes(old.work.state)
                        || Date.parse(old.claim.claimedAt) + old.heartbeatTtlSeconds * 1000 <= Date.now());
                    };
                    if (!await current() || !await obsolete()) throw new Error("Management worker remains current or takeover claim lost");
                    const recoveredKey = JSON.stringify([scope.workspaceId, identity.workId, identity.attemptId, recovered.handle.id]);
                    const takeover = {authorize: current};
                    processes.set(recoveredKey, {observation: { ...delivery, workId: identity.workId, attemptId: identity.attemptId, runtimeId: recovered.locator.sandboxId }, slot, handle: recovered.handle, takeover, current: async () => {
                      if (!await takeover.authorize()) throw new Error("Takeover claim lost; old handle cleanup unauthorized");
                      return !await obsolete();
                    }});
                    await retire(recoveredKey, { workId: work.id, generation });
                    if (controller.signal.aborted || !await current()) throw new Error("Work claim lost before replacement launch");
                    handle = await observed("native-start", () => sandbox.startManagedProcess(spec));
                  }
                  const suspend = idleExitMs === undefined ? undefined
                    : () => observed("idle-pause", () => pauseIdleWorkSandbox({ sql: input.sql, sessions, environments, sandboxes: input.sandboxes, ...scope, sessionId: delivery.sessionId, idleExitMs }));
                  processes.set(JSON.stringify([scope.workspaceId, work.id, generation]), { observation: { ...delivery, generation, runtimeId: diagnosticRuntimeId(sandbox) }, slot, handle, current: owned, renew: () => sandbox.renewActivityTimeout(), ...(suspend === undefined ? {} : { suspend }) });
                });
              });
            },
          },
        });
        const completed = worker.run(controller.signal).catch(error => {
          if (!controller.signal.aborted) input.onError(error);
        }).finally(() => { workers.delete(key); });
        workers.set(key, { worker, completed });
        await worker.drain(controller.signal);
      }
    }
  })().catch(error => { if (!controller.signal.aborted) input.onError(error); }).finally(() => { draining = undefined; });
  return {
    async start() {
      if (started) return;
      started = true;
      if (command === undefined && !input.recovery) return;
      if (command !== undefined && !origin) throw new Error("PUBLIC_BASE_URL is required for Work runner bootstrap");
      await tick();
      if (controller.signal.aborted) return;
      timer = setInterval(() => { void tick(); }, 1_000);
      timer.unref?.();
    },
    async stop() {
      controller.abort();
      if (timer !== undefined) clearInterval(timer);
      await draining;
      await Promise.all([...workers.values()].map(worker => worker.completed));
      workers.clear();
      for (const timer of pauseLater) clearTimeout(timer);
      pauseLater.clear();
      await Promise.all([...suspending]);
      await Promise.all([...processes].map(([key, process]) => handoff(process.slot, () => retire(key)).catch(error => input.onError(error))));
    },
  };
}
