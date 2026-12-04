// A Work stopped while no turn is open (the runner idle, or its turn already
// completed within the interrupt grace) ends cleanly: no grace stop of the
// harness, no failure settlement, no error (review L1).
import { expect, it } from "vitest";
import { createNodeManagedAcpWorkItemRunner } from "../src/node-work-item.js";
import { noticeWorkStopped } from "../src/work-stop-notice.js";
import { buildWorkFinalizationRoutes } from "../../http-routes/src/work-finalization.js";
import { WorkFinalizationApplication } from "../../managed-agents-application/src/work-finalization/application.js";

const environment = { ANTHROPIC_ENVIRONMENT_ID:"env",ANTHROPIC_SESSION_ID:"s",ANTHROPIC_WORK_ID:"work",OPENMA_HARNESS_ID:"test",ANTHROPIC_WORK_SECRET:Buffer.from(JSON.stringify({sessions_token:"scoped",api_base_url:"https://host"})).toString("base64url") };

/** A resident harness: it runs until its signal aborts. `turn` admits (and
 * then publishes) one turn before the stop notice. */
function fixture(turn: "none" | "completes-in-grace") {
  const effects: string[] = [];
  let stopping = false;
  const app = new WorkFinalizationApplication({ persistence: {
    inspect: async () => ({ type: "current", consumed: false, revision: 3, terminal: null }),
    commit: async () => { effects.push("commit"); throw Error("unexpected commit"); },
  }, host: { prepare: async () => { throw Error("unexpected checkpoint"); }, publish: async () => ({ type: "published" }) } });
  const routes = buildWorkFinalizationRoutes({ authenticate: async () => ({ workspaceId:"ws",environmentId:"env",sessionId:"s",workId:"work",generation:2,holder:"holder" }), applicationFor: async () => app });
  const fetch: typeof globalThis.fetch = async (raw, init) => {
    const req = new Request(raw, init); const action = new URL(req.url).pathname.split("/").at(-1)!;
    effects.push(action);
    if (action === "startup-boundary") return Response.json({ revision: 3 });
    return routes.fetch(new Request(req.url.replace("/v1/oma/sessions", ""), req));
  };
  let hooks: { admitted(id: string): void; published(id: string): void } | undefined;
  const runner = createNodeManagedAcpWorkItemRunner({ environment, fetch,
    interruptGraceMs: 100,
    heartbeatIntervalMs: 20,
    recovery: { resolveTurn: async () => "turn" },
    supervisorFactory: (observer: { admitted(id: string): void; published(id: string): void }) => { hooks = observer; return { serve: async () => {}, resolveHarness: async () => ({ start: async (input: { signal: AbortSignal }) => {
      effects.push("start");
      const completed = new Promise<{ exitCode: number }>(resolve => input.signal.addEventListener("abort", () => resolve({ exitCode: 0 }), { once: true }));
      setTimeout(() => {
        if (turn === "completes-in-grace") hooks!.admitted("turn");
        noticeWorkStopped();
        if (turn === "completes-in-grace") setTimeout(() => hooks!.published("turn"), 30);
        // The server stopped the Work: the next heartbeat says so.
        setTimeout(() => { stopping = true; }, 250);
      }, 20);
      return { completed, drain: async () => { effects.push("drain"); }, stop: async (why: string) => { effects.push(`stop-model ${why}`); } };
    } }) }; },
    lifecycleClient: { ack: async () => ({}), heartbeat: async () => ({ last_heartbeat: "one", lease_extended: !stopping, state: stopping ? "stopping" : "running", ttl_seconds: 90 }),
      stop: async () => { effects.push("work-stop"); return {}; } },
    scheduler: { sleep: (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }) },
  } as never);
  return { runner, effects };
}

it("a Work stopped while the runner is idle ends cleanly: no grace stop, nothing settled", async () => {
  const f = fixture("none");
  await expect(f.runner.run()).resolves.toBeUndefined();
  expect(f.effects.filter(e => e.startsWith("stop-model ") || ["work-failed", "commit", "work-finalize"].includes(e))).toEqual(["stop-model aborted"]);
  expect(f.effects).toContain("start");
});

it("a turn that completes within the interrupt grace is not cut short, and the stop that follows is clean", async () => {
  const f = fixture("completes-in-grace");
  await expect(f.runner.run()).resolves.toBeUndefined();
  // Only the teardown stop after the Work ended; never the grace's.
  expect(f.effects.filter(e => e.startsWith("stop-model ") || ["work-failed", "commit"].includes(e))).toEqual(["stop-model aborted"]);
});
