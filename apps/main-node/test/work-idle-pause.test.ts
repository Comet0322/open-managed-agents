import { describe, expect, it } from "vitest";
import { createNodeEnvironmentWorkWorker, pauseIdleWorkSandbox } from "../../../packages/control-plane-node/src/lib/node-environment-work-worker";

/** The SQL the pause asks: is there live Work for this Session? */
function sql(live: boolean) {
  const asked: unknown[][] = [];
  return { asked, client: { prepare: (query: string) => ({ bind: (...args: unknown[]) => ({ first: async () => {
    asked.push([query, ...args]);
    return live ? { live: 1 } : null;
  } }) }) } };
}

function fixture(input: { live?: boolean; archived?: boolean; environmentArchived?: boolean } = {}) {
  const db = sql(input.live ?? false);
  const built: unknown[] = [];
  const session = { id: "sess", archivedAt: input.archived ? "2026-12-04T00:00:00Z" : null };
  const environment = { id: "env", archivedAt: input.environmentArchived ? "2026-12-04T00:00:00Z" : null };
  const pause = () => pauseIdleWorkSandbox({
    sql: db.client as never,
    sessions: { find: async () => session as never },
    environments: { find: async () => environment as never },
    sandboxes: { build: (args: unknown) => { built.push(args); return { idlePause: async () => "paused" as const } as never; } },
    workspaceId: "ws", environmentId: "env", sessionId: "sess",
  });
  return { db, built, pause };
}

describe("pause after an idle Work exit", () => {
  it("pauses the Session's sandbox through a fresh, unfenced session sandbox", async () => {
    const f = fixture();
    expect(await f.pause()).toBe("paused");
    expect(f.built).toEqual([{ workspaceId: "ws", session: expect.objectContaining({ id: "sess" }), environment: expect.objectContaining({ id: "env" }) }]);
    expect(f.db.asked[0]).toEqual([expect.stringContaining("state IN ('queued', 'starting', 'active', 'stopping')"), "ws", "sess"]);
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
