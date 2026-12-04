import { describe, expect, it } from "vitest";
import { createNodeEnvironmentWorkWorker, pauseIdleWorkSandbox } from "../../../packages/control-plane-node/src/lib/node-environment-work-worker";
import { NodeSessionSandboxes, type NodeSessionSandboxOptions } from "../../../packages/control-plane-node/src/lib/node-session-sandbox";

const IDLE_EXIT_MS = 60_000;
const NOW = Date.parse("2026-12-04T12:00:00.000Z");

/** The SQL the pause asks: is there live Work for this Session, and when was
 * its last event? */
function sql(live: boolean, lastEventAt: number | null) {
  const asked: unknown[][] = [];
  return { asked, client: { prepare: (query: string) => ({ bind: (...args: unknown[]) => ({ first: async () => {
    asked.push([query, ...args]);
    if (query.includes("managed_session_events")) return { last: lastEventAt };
    return live ? { live: 1 } : null;
  } }) }) } };
}

function fixture(input: { live?: boolean; archived?: boolean; environmentArchived?: boolean; lastEventAt?: number | null } = {}) {
  const db = sql(input.live ?? false, input.lastEventAt === undefined ? NOW - IDLE_EXIT_MS - 2_000 : input.lastEventAt);
  const built: unknown[] = [];
  const session = { id: "sess", archivedAt: input.archived ? "2026-12-04T00:00:00Z" : null };
  const environment = { id: "env", archivedAt: input.environmentArchived ? "2026-12-04T00:00:00Z" : null };
  const pause = () => pauseIdleWorkSandbox({
    sql: db.client as never,
    sessions: { find: async () => session as never },
    environments: { find: async () => environment as never },
    sandboxes: { idlePauseSession: async (args: unknown) => { built.push(args); return "paused" as const; } },
    workspaceId: "ws", environmentId: "env", sessionId: "sess", idleExitMs: IDLE_EXIT_MS, now: NOW,
  });
  return { db, built, pause };
}

describe("pause after an idle Work exit", () => {
  it("only after an idle exit: a Work that ended seconds after the Session's last event keeps its sandbox until the Session has been quiet for the window", async () => {
    // An interrupt or a failure ends the Work right after its last event:
    // not now, but once the idle window has passed since that event.
    for (const [lastEventAt, inMs] of [[NOW - 3_000, IDLE_EXIT_MS - 3_000], [NOW - IDLE_EXIT_MS * 0.5, IDLE_EXIT_MS * 0.5]] as const) {
      const f = fixture({ lastEventAt });
      expect(await f.pause()).toEqual({ type: "later", inMs });
      expect(f.built).toEqual([]);
    }
    const none = fixture({ lastEventAt: null });
    expect(await none.pause()).toBe("skipped");
    // Quiet for (most of) the idle window: the runner left on idle.
    const quiet = fixture({ lastEventAt: NOW - IDLE_EXIT_MS * 0.8 });
    expect(await quiet.pause()).toBe("paused");
  });

  it("pauses the Session's sandbox through a fresh, unfenced session sandbox", async () => {
    const f = fixture();
    expect(await f.pause()).toBe("paused");
    expect(f.built).toEqual([{ workspaceId: "ws", session: expect.objectContaining({ id: "sess" }), environment: expect.objectContaining({ id: "env" }) }]);
    // A stopping Work counts only while its lease holds.
    expect(f.db.asked[0]).toEqual([expect.stringContaining("state = 'stopping' AND claim_at + heartbeat_ttl_seconds * 1000 > ?"), "ws", "sess", NOW]);
  });

  it("leaves the sandbox to new Work that input already queued", async () => {
    const f = fixture({ live: true });
    expect(await f.pause()).toBe("skipped");
    expect(f.built).toEqual([]);
  });

  it("leaves an archived Session's sandbox to its release", async () => {
    for (const archived of [{ archived: true }, { environmentArchived: true }]) {
      const f = fixture(archived);
      expect(await f.pause()).toBe("skipped");
      expect(f.built).toEqual([]);
    }
  });
});

describe("OPENMA_WORK_IDLE_EXIT_MS on the host", () => {
  const config = (value: string | undefined) => ({ sandbox: { environment: value === undefined ? {} : { OPENMA_WORK_IDLE_EXIT_MS: value } }, http: {}, execution: { ownerId: "node" } });
  it("refuses a malformed value at start-up", () => {
    expect(() => createNodeEnvironmentWorkWorker({ config: config("5m") } as never)).toThrow(/OPENMA_WORK_IDLE_EXIT_MS/);
  });
  it("accepts unset, empty and a number", () => {
    for (const value of [undefined, "", "120000", "off"]) {
      expect(() => createNodeEnvironmentWorkWorker({ config: config(value), sql: {}, work: {}, sandboxes: {}, capabilities: {}, application: () => ({}), onError: () => {} } as never)).not.toThrow();
    }
  });
});

describe("NodeSessionSandboxes.idlePauseSession", () => {
  it("pauses through a facade it never registers: get() keeps the Session's current one", async () => {
    const sandboxes = new NodeSessionSandboxes({
      createV1: async () => { throw new Error("unused"); },
      storage: { attach: async () => {}, synchronize: async () => {} },
      substitutions: async () => [], token: async () => "t", relay: () => null, isFenceActive: async () => true,
      idlePauseMs: 60_000, warn: () => {},
    } as unknown as NodeSessionSandboxOptions);
    const context = {
      workspaceId: "ws", session: { id: "sess", resources: [], vaultIds: [], agent: { id: "agent", version: 1 } },
      environment: { id: "env", config: { type: "cloud", networking: { type: "unrestricted" } } },
    } as unknown as Parameters<NodeSessionSandboxes["build"]>[0];
    const current = sandboxes.build(context);
    // No record: nothing to pause, but the facade question is what matters.
    expect(await sandboxes.idlePauseSession(context)).toBe("skipped");
    expect(sandboxes.get(context)).toBe(current);
  });
});
