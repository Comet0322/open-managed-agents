// Native management launch for OpenSandbox (SandboxManagedProcessPort).
// Environment Work launches its runner through it. The sandbox image carries
// a trusted launcher (template/managed-launcher.mjs, root-owned, named by
// OPENSANDBOX_MANAGED_LAUNCHER); this side talks to it through execd with
// the official SDK: each request is an owner-only file, the reply one JSON
// line. Like the E2B adapter, an outcome that cannot be known closes the
// launcher for this adapter object until destroy: never retry a start.
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import type { Sandbox as SdkSandbox } from "@alibaba-group/opensandbox";
import type { SandboxManagedProcessHandle, SandboxManagedProcessSpec } from "@open-managed-agents/sandbox";

export const MANAGED_LAUNCHER_VERSION = "oma-opensandbox-managed-v1";
const REQUEST_ROOT = "/tmp/oma-managed-requests";
const IDENTITY_KEYS = ["workspaceId", "sessionId", "workId", "attemptId"] as const;
const HOLDER_HASH = /^[a-f0-9]{64}$/;

export interface OpenSandboxManagedIdentity {
  workspaceId: string;
  sessionId: string;
  workId: string;
  attemptId: string;
}

export interface OpenSandboxManagedLocator {
  sandboxId: string;
  id: string;
  epoch: string;
  pid: number;
  identity: OpenSandboxManagedIdentity;
  status: "running" | "exited";
  /** SHA-256 of the started process's sandbox token random part, when its
   * replacement environment carried OPENMA_SANDBOX_TOKEN. */
  holderHash?: string;
}

/** What the launcher channel needs from the adapter. */
export interface ManagedHost {
  readonly id: string;
  readonly workspaceRoot: string;
  managedClient(): SdkSandbox;
  writePrivateFiles(dir: string, files: Record<string, Uint8Array>): Promise<void>;
  removeDirectory(dir: string): Promise<void>;
  /** The provider definitively reports the sandbox stopped or absent. */
  gone(): Promise<boolean>;
}

type Outcome = "rejected" | "unknown";
function failure(message: string, outcome: Outcome, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { outcome });
}

/** A launcher path is baked into the image: absolute and shell-inert. */
export function checkedLauncherPath(value: string | undefined): string | undefined {
  const path = value?.trim();
  if (!path) return undefined;
  if (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.includes("/../") || path.endsWith("/..")) {
    throw new TypeError("OPENSANDBOX_MANAGED_LAUNCHER must be an absolute path of letters, digits, '.', '_', '-' and '/'");
  }
  return path;
}

export function checkedManagedSpec(spec: SandboxManagedProcessSpec): SandboxManagedProcessSpec {
  if (typeof spec.command !== "string" || !spec.command.startsWith("/") || spec.command.includes("\0")) throw new TypeError("Absolute management command required");
  if (spec.cwd !== undefined && (typeof spec.cwd !== "string" || !spec.cwd.startsWith("/") || spec.cwd.includes("\0"))) throw new TypeError("Absolute management cwd required");
  if ((spec.args ?? []).some(arg => typeof arg !== "string" || arg.includes("\0"))) throw new TypeError("Invalid management argv");
  for (const [name, value] of Object.entries(spec.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== "string" || value.includes("\0")) throw new TypeError("Invalid replacement environment");
  }
  return { command: spec.command, args: [...(spec.args ?? [])], env: { ...spec.env }, ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }) };
}

export function checkedManagedIdentity(identity: OpenSandboxManagedIdentity | undefined): OpenSandboxManagedIdentity | undefined {
  if (identity === undefined) return undefined;
  if (!identity || Object.keys(identity).length !== IDENTITY_KEYS.length
    || IDENTITY_KEYS.some(key => typeof identity[key] !== "string" || !identity[key].length || identity[key].length > 256 || identity[key].includes("\0"))) {
    throw new TypeError("Invalid OpenSandbox management identity");
  }
  return Object.fromEntries(IDENTITY_KEYS.map(key => [key, identity[key]])) as unknown as OpenSandboxManagedIdentity;
}

function quote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

function lastJsonLine(lines: ReadonlyArray<{ text: string }>): Record<string, unknown> | undefined {
  const text = lines.map(line => line.text).join("").trim();
  const last = text.split("\n").pop()?.trim();
  if (!last) return undefined;
  try {
    const parsed = JSON.parse(last) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export class ManagedLauncher {
  private ready?: Promise<void>;
  private closed = false;

  constructor(private readonly host: ManagedHost, private readonly launcher: string | undefined) {}

  close(): void { this.closed = true; }

  private async request(op: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const launcher = this.launcher;
    if (!launcher) throw failure("Trusted OpenSandbox management launcher is required (OPENSANDBOX_MANAGED_LAUNCHER)", "rejected");
    let dir: string | undefined;
    const argv = [launcher, op];
    if (body !== undefined) {
      dir = `${REQUEST_ROOT}/${randomUUID()}`;
      // Owner-only and off argv: a start carries the Work credential.
      await this.host.writePrivateFiles(dir, { "request.json": Buffer.from(JSON.stringify(body)) });
      argv.push(`${dir}/request.json`);
    }
    try {
      let execution;
      try {
        execution = await this.host.managedClient().commands.run(argv.map(quote).join(" "), { background: false, timeoutSeconds: 30 });
      } catch (error) {
        throw failure("OpenSandbox management request outcome unknown", "unknown", error);
      }
      const reply = lastJsonLine(execution.logs.stdout);
      if (!reply) throw failure("OpenSandbox management launcher gave no reply", "unknown");
      if (reply.ok !== true) {
        throw failure(typeof reply.error === "string" ? reply.error : "OpenSandbox management request failed", reply.rejected === true ? "rejected" : "unknown");
      }
      return reply;
    } finally {
      if (dir) await this.host.removeDirectory(dir).catch(() => undefined);
    }
  }

  private ensureReady(): Promise<void> {
    this.ready ??= this.request("ready").then(reply => {
      if (reply.version !== MANAGED_LAUNCHER_VERSION) throw failure("Trusted OpenSandbox management launcher is not ready", "rejected");
    });
    // A failed readiness check is re-run on the next call.
    this.ready.catch(() => { this.ready = undefined; });
    return this.ready;
  }

  async start(spec: SandboxManagedProcessSpec, identity?: OpenSandboxManagedIdentity): Promise<SandboxManagedProcessHandle> {
    if (this.closed) throw new Error("OpenSandbox management launcher is closed");
    const checked = checkedManagedSpec(spec);
    checked.cwd ??= this.host.workspaceRoot;
    const bound = checkedManagedIdentity(identity);
    await this.ensureReady();
    let reply: Record<string, unknown>;
    try { reply = await this.request("start", { spec: checked, ...(bound ? { identity: bound } : {}), sandboxId: this.host.id }); }
    catch (error) {
      if ((error as { outcome?: Outcome }).outcome === "rejected") throw error;
      this.closed = true;
      throw failure("OpenSandbox management launch outcome unknown; recover only the exact management locator", "unknown", error);
    }
    if (typeof reply.id !== "string" || typeof reply.epoch !== "string" || !Number.isSafeInteger(reply.pid) || Number(reply.pid) <= 0) {
      this.closed = true;
      throw failure("Invalid OpenSandbox management acknowledgement", "unknown");
    }
    return this.handle(reply.id, reply.epoch, Number(reply.pid), bound);
  }

  private handle(target: string, epoch: string, pid: number, identity?: OpenSandboxManagedIdentity, bound: Record<string, unknown> = {}): SandboxManagedProcessHandle {
    const request = (op: string, extra: Record<string, unknown> = {}) =>
      this.request(op, { target, epoch, ...(identity ? { identity } : {}), ...bound, ...extra });
    // A request that fails on a sandbox the provider reports gone found its
    // answer: nothing runs there any more (as the E2B adapter's absence check).
    const absent = async (error: unknown): Promise<true> => {
      if (await this.host.gone().catch(() => false)) return true;
      throw error;
    };
    return {
      id: target, pid,
      async getStatus() {
        let reply: Record<string, unknown>;
        try { reply = await request("status"); }
        catch (error) { await absent(error); return "exited"; }
        if (reply.status !== "running" && reply.status !== "exited") throw new Error("Invalid OpenSandbox management status");
        return reply.status;
      },
      async kill(signal: string) {
        if (signal !== "SIGTERM" && signal !== "SIGKILL") throw new TypeError("Unsupported management signal");
        try { await request("kill", { signal }); }
        catch (error) { await absent(error); }
      },
    };
  }

  /** The sandbox's management slot, for reconnecting after a restart.
   * Discovery grants no kill authority beyond restoreManagedProcess. */
  async inspect(): Promise<OpenSandboxManagedLocator> {
    await this.ensureReady();
    const reply = await this.request("inspect", {});
    if (typeof reply.id !== "string" || typeof reply.epoch !== "string" || !Number.isSafeInteger(reply.pid) || Number(reply.pid) <= 0
      || (reply.status !== "running" && reply.status !== "exited")) throw new Error("Invalid OpenSandbox management locator");
    if (reply.holderHash !== undefined && (typeof reply.holderHash !== "string" || !HOLDER_HASH.test(reply.holderHash) || reply.sandboxId !== this.host.id)) {
      throw new Error("Invalid process-bound holder hash or sandbox");
    }
    const identity = checkedManagedIdentity(reply.identity as OpenSandboxManagedIdentity);
    if (!identity) throw new Error("OpenSandbox management identity unavailable");
    return { sandboxId: this.host.id, id: reply.id, epoch: reply.epoch, pid: Number(reply.pid), status: reply.status, identity,
      ...(reply.holderHash === undefined ? {} : { holderHash: reply.holderHash as string }) };
  }

  /** A handle for exactly the located process: its id, epoch, identity and
   * holder must all still be what the launcher recorded. */
  async restore(locator: OpenSandboxManagedLocator): Promise<SandboxManagedProcessHandle> {
    if (!locator || locator.sandboxId !== this.host.id) throw new Error("OpenSandbox management locator belongs to another sandbox");
    const identity = checkedManagedIdentity(locator.identity);
    if (!identity) throw new Error("OpenSandbox management locator has no identity");
    if (locator.holderHash !== undefined && !HOLDER_HASH.test(locator.holderHash)) throw new Error("Invalid process-bound holder hash");
    if (!Number.isSafeInteger(locator.pid) || locator.pid <= 0) throw new Error("Invalid OpenSandbox management locator");
    await this.ensureReady();
    const handle = this.handle(locator.id, locator.epoch, locator.pid, identity, {
      requireBound: true, ...(locator.holderHash === undefined ? {} : { holderHash: locator.holderHash, sandboxId: locator.sandboxId }),
    });
    await handle.getStatus(); // The exact process must still be known, not merely a slot match.
    return handle;
  }
}
