// Native management launch through the official SDK against an HTTP double
// of execd (the same double as opensandbox.test.ts): what the adapter sends
// to the trusted launcher and how it reads the replies.
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenSandbox, optionsFromEnvironment, sandboxProvider } from "../src/index";
import { completed, mockSdkServer, type RecordedRequest } from "./sdk-http";

const ctx = { sessionId: "session-test", workdir: "/workspace" };
const env = { OPENSANDBOX_DOMAIN: "control.test:8080", OPENSANDBOX_API_KEY: "provider-secret", OPENSANDBOX_MANAGED_LAUNCHER: "/opt/oma-managed/launcher.mjs" };
const identity = { workspaceId: "ws", sessionId: "sess", workId: "work", attemptId: "att" };
const allocations: OpenSandbox[] = [];
afterEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  await Promise.all(allocations.splice(0).map(sandbox => sandbox.destroy().catch(() => undefined)));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stream(...events: unknown[]) {
  const text = events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join("");
  return new Response(text, { headers: { "Content-Type": "text/event-stream" } });
}
const reply = (body: Record<string, unknown>) => stream({ type: "stdout", text: JSON.stringify(body) + "\n" }, completed);

/** A launcher double: answers by operation, from the request files the
 * adapter uploaded. The double's override may answer asynchronously. */
function launcherServer(answers: Record<string, (request: Record<string, unknown>) => Response>) {
  const server = mockSdkServer();
  const uploads = new Map<string, Promise<Record<string, unknown>>>();
  const ops: string[] = [];
  const later = (work: () => Promise<Response>) => work() as unknown as Response;
  server.override = (call: RecordedRequest) => {
    if (call.url.pathname.endsWith("/files/upload")) {
      const form = call.body as FormData;
      const parsed = (async () => {
        const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as { path: string };
        return { path: metadata.path, body: JSON.parse(await (form.get("file") as Blob).text()) as Record<string, unknown> };
      })();
      return later(async () => {
        const { path, body } = await parsed;
        uploads.set(path, Promise.resolve(body));
        return new Response(null, { status: 204 });
      });
    }
    const command = (call.body as { command?: string } | undefined)?.command;
    if (!call.url.pathname.endsWith("/command") || !command?.startsWith("'/opt/oma-managed/launcher.mjs'")) return undefined;
    const [, op, file] = command.split(" ").map(part => part.replace(/^'|'$/g, ""));
    ops.push(op);
    return later(async () => {
      const request = file ? await (uploads.get(file) ?? Promise.resolve({})) : {};
      return answers[op]?.(request) ?? reply({ ok: false, error: "unexpected", rejected: true });
    });
  };
  return { server, uploads, ops };
}

async function create(extra: Record<string, string> = {}) {
  const sandbox = await sandboxProvider.create(ctx, { ...env, ...extra });
  allocations.push(sandbox);
  return sandbox;
}

describe("OpenSandbox native management launch", () => {
  it("starts through the trusted launcher with the spec in an owner-only file, not on argv", async () => {
    const seen: Record<string, unknown>[] = [];
    const { server, ops } = launcherServer({
      ready: () => reply({ ok: true, version: "oma-opensandbox-managed-v1" }),
      start: request => { seen.push(request); return reply({ ok: true, id: "slot-1", epoch: "ep", pid: 42 }); },
      status: request => { seen.push(request); return reply({ ok: true, status: "running" }); },
      kill: request => { seen.push(request); return reply({ ok: true }); },
    });
    const sandbox = await create();
    await sandbox.setEnvVars({ SESSION_ONLY: "never-for-management" });
    const handle = await sandbox.startManagedProcess({ command: "/usr/local/bin/oma-runner", args: ["--work", "w"], env: { OPENMA_WORK_TOKEN: "work-secret" }, cwd: "/workspace" }, identity);
    expect(handle).toMatchObject({ id: "slot-1", pid: 42 });
    expect(await handle.getStatus()).toBe("running");
    await handle.kill("SIGTERM");
    expect(ops).toEqual(["ready", "start", "status", "kill"]);
    expect(seen[0]).toEqual({ spec: { command: "/usr/local/bin/oma-runner", args: ["--work", "w"], env: { OPENMA_WORK_TOKEN: "work-secret" }, cwd: "/workspace" }, identity, sandboxId: sandbox.id });
    expect(seen[1]).toEqual({ target: "slot-1", epoch: "ep", identity });
    expect(seen[2]).toEqual({ target: "slot-1", epoch: "ep", identity, signal: "SIGTERM" });
    const launches = server.calls.filter(call => call.url.pathname.endsWith("/command") && String((call.body as { command: string }).command).startsWith("'/opt/"));
    for (const call of launches) {
      const body = call.body as { command: string; envs?: Record<string, string> };
      expect(body.command).not.toContain("work-secret");
      expect(body.envs ?? {}).toEqual({});
    }
    const uploads = server.calls.filter(call => call.url.pathname.endsWith("/files/upload"));
    expect(uploads.length).toBeGreaterThan(0);
    for (const call of uploads) expect(JSON.parse(await ((call.body as FormData).get("metadata") as Blob).text()).mode).toBe(600);
  });

  it("keeps a rejected start retryable and closes the launcher on an unknown outcome", async () => {
    let starts = 0;
    launcherServer({
      ready: () => reply({ ok: true, version: "oma-opensandbox-managed-v1" }),
      start: () => (++starts === 1 ? reply({ ok: false, error: "management worker busy", rejected: true })
        : new Response("upstream gone", { status: 502 })),
    });
    const sandbox = await create();
    const spec = { command: "/usr/local/bin/oma-runner", env: {} };
    // The exact message Environment Work recovers from (node-environment-work-worker).
    await expect(sandbox.startManagedProcess(spec, identity)).rejects.toMatchObject({ outcome: "rejected", message: "management worker busy" });
    await expect(sandbox.startManagedProcess(spec, identity)).rejects.toMatchObject({ outcome: "unknown" });
    await expect(sandbox.startManagedProcess(spec, identity)).rejects.toThrow("closed");
  });

  it("refuses without a configured, ready launcher and validates specs locally", async () => {
    const { ops } = launcherServer({ ready: () => reply({ ok: false, error: "untrusted launcher", rejected: true }) });
    const bare = await create({ OPENSANDBOX_MANAGED_LAUNCHER: "" });
    await expect(bare.startManagedProcess({ command: "/bin/true", env: {} })).rejects.toThrow("OPENSANDBOX_MANAGED_LAUNCHER");
    const sandbox = await create();
    await expect(sandbox.startManagedProcess({ command: "relative", env: {} })).rejects.toThrow("Absolute");
    await expect(sandbox.startManagedProcess({ command: "/bin/true", env: { "BAD-NAME": "x" } })).rejects.toThrow("environment");
    await expect(sandbox.startManagedProcess({ command: "/bin/true", env: {} }, { ...identity, extra: "x" } as never)).rejects.toThrow("identity");
    await expect(sandbox.startManagedProcess({ command: "/bin/true", env: {} })).rejects.toThrow("untrusted launcher");
    expect(ops).toEqual(["ready"]);
    expect(() => optionsFromEnvironment({ ...env, OPENSANDBOX_MANAGED_LAUNCHER: "launcher" })).toThrow("absolute");
    expect(() => optionsFromEnvironment({ ...env, OPENSANDBOX_MANAGED_LAUNCHER: "/opt/x'; rm -rf /" })).toThrow("absolute");
  });

  it("reads a status or kill on a sandbox the provider reports gone as exited, not unknown", async () => {
    const { server } = launcherServer({
      ready: () => reply({ ok: true, version: "oma-opensandbox-managed-v1" }),
      start: () => reply({ ok: true, id: "slot-1", epoch: "ep", pid: 42 }),
      status: () => new Response("gone", { status: 404 }),
      kill: () => new Response("gone", { status: 404 }),
    });
    const sandbox = await create();
    const handle = await sandbox.startManagedProcess({ command: "/usr/local/bin/oma-runner", env: {} }, identity);
    // Still running: a failed request is an unknown outcome, never "exited".
    await expect(handle.getStatus()).rejects.toThrow();
    // The sandbox expired: the provider answers 404 for it.
    server.override = (call: { url: URL; method: string }) => call.method === "GET" && call.url.pathname.endsWith("/sb-1")
      ? Response.json({ code: "NOT_FOUND" }, { status: 404 }) : undefined;
    expect(await handle.getStatus()).toBe("exited");
    await expect(handle.kill("SIGKILL")).resolves.toBeUndefined();
  });

  it("inspects the slot and restores only the exact, holder-bound process", async () => {
    const holderHash = "a".repeat(64);
    const statuses: Record<string, unknown>[] = [];
    const { server } = launcherServer({
      ready: () => reply({ ok: true, version: "oma-opensandbox-managed-v1" }),
      inspect: () => reply({ ok: true, id: "slot-1", epoch: "ep", pid: 42, identity, status: "running", holderHash, sandboxId: currentId }),
      status: request => {
        statuses.push(request);
        return request.target === "slot-1" ? reply({ ok: true, status: "exited" }) : reply({ ok: false, error: "no such management process", rejected: true });
      },
    });
    let currentId = "";
    const sandbox = await create();
    currentId = sandbox.id;
    const locator = await sandbox.inspectManagedProcessSlot();
    expect(locator).toEqual({ sandboxId: sandbox.id, id: "slot-1", epoch: "ep", pid: 42, identity, status: "running", holderHash });
    const handle = await sandbox.restoreManagedProcess(locator);
    expect(await handle.getStatus()).toBe("exited");
    expect(statuses[0]).toEqual({ target: "slot-1", epoch: "ep", identity, requireBound: true, holderHash, sandboxId: sandbox.id });
    await expect(sandbox.restoreManagedProcess({ ...locator, sandboxId: "other" })).rejects.toThrow("another sandbox");
    await expect(sandbox.restoreManagedProcess({ ...locator, id: "slot-2" })).rejects.toThrow("no such management process");
    await expect(sandbox.restoreManagedProcess({ ...locator, identity: undefined } as never)).rejects.toThrow("identity");
    // A holder bound to another sandbox is not this sandbox's locator.
    currentId = "other";
    await expect(sandbox.inspectManagedProcessSlot()).rejects.toThrow("holder");
    expect(server.calls.length).toBeGreaterThan(0);
  });
});
