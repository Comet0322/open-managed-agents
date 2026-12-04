// A turn whose final input drain failed (an inputs read that did not say
// `stopped`, say one racing an interrupt's stop) is settled as interrupted
// when the server, asked once more, says the Work was stopped: never left
// consumed and open (the Multica e2e's c1).
import { expect, it } from "vitest";
import { createNodeManagedAcpWorkItemRunner } from "../src/node-work-item.js";
import { buildWorkFinalizationRoutes } from "../../http-routes/src/work-finalization.js";
import { WorkFinalizationApplication } from "../../managed-agents-application/src/work-finalization/application.js";

const environment = { ANTHROPIC_ENVIRONMENT_ID:"env",ANTHROPIC_SESSION_ID:"s",ANTHROPIC_WORK_ID:"work",OPENMA_HARNESS_ID:"test",ANTHROPIC_WORK_SECRET:Buffer.from(JSON.stringify({sessions_token:"scoped",api_base_url:"https://host"})).toString("base64url") };
const terminalOf = (revision: number, stopReason: { type: string }) => ({ eventId: "idle", turnId: "turn", workId: "work", generation: 2, revision, stopReason });

function fixture(probeAnswer: unknown) {
  const effects: string[] = [];
  let revision = 3, consumed = false, terminal: ReturnType<typeof terminalOf> | null = null;
  const app = new WorkFinalizationApplication({ persistence: {
    inspect: async () => ({ type: "current", consumed, revision, terminal }),
    commit: async (input: { stopReason: { type: string } }) => { revision++; terminal = terminalOf(revision, input.stopReason); effects.push(`commit ${input.stopReason.type}`); return { type: "current", consumed, revision, terminal }; },
  }, host: { prepare: async () => ({ type: "prepared" }), publish: async () => ({ type: "published" }) } } as never);
  const routes = buildWorkFinalizationRoutes({ authenticate: async () => ({ workspaceId:"ws",environmentId:"env",sessionId:"s",workId:"work",generation:2,holder:"holder" }), applicationFor: async () => app });
  const fetch: typeof globalThis.fetch = async (raw, init) => {
    const req = new Request(raw, init); const action = new URL(req.url).pathname.split("/").at(-1)!;
    effects.push(action);
    if (action === "startup-boundary") return Response.json({ revision: 3 });
    if (action === "inputs-read") return Response.json(probeAnswer, { status: (probeAnswer as { type?: string }).type === "rejected" ? 409 : 200 });
    return routes.fetch(new Request(req.url.replace("/v1/oma/sessions", ""), req));
  };
  let hooks: { admitted(id: string): void } | undefined;
  const drainFailure = Object.assign(new Error("Managed turn finalization failed (drain-turn): Work inputs HTTP 409"), {
    name: "ManagedHarnessFinalizationError", phase: "drain-turn", terminalState: "not-published",
    completion: { type: "session.complete", sessionId: "s", turnId: "turn" },
  });
  const runner = createNodeManagedAcpWorkItemRunner({ environment, fetch,
    recovery: { resolveTurn: async () => "turn" },
    supervisorFactory: (observer: { admitted(id: string): void }) => { hooks = observer; return { serve: async () => {}, resolveHarness: async () => ({ start: async () => {
      effects.push("start"); hooks!.admitted("turn"); consumed = true; revision = 4;
      return { completed: Promise.reject(drainFailure), drain: async () => {}, stop: async () => { effects.push("stop-model"); } };
    } }) }; },
    lifecycleClient: { ack: async () => ({}), heartbeat: async () => ({ last_heartbeat: "one", lease_extended: true, state: "running", ttl_seconds: 90 }), stop: async () => { effects.push("work-stop"); return {}; } },
    scheduler: { sleep: async (_ms: number, signal: AbortSignal) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) },
  } as never);
  return { runner, effects };
}

it("a drain failure of a Work the server says was stopped settles the turn as interrupted", async () => {
  const f = fixture({ type: "stopped" });
  await f.runner.run();
  expect(f.effects).toContain("inputs-read");
  expect(f.effects).toContain("commit end_turn");
  expect(f.effects.filter(e => e === "work-publish")).toHaveLength(1);
});

it("a drain failure of a Work that was not stopped stays a failure, as before", async () => {
  const f = fixture({ type: "rejected" });
  await expect(f.runner.run()).rejects.toMatchObject({ phase: "finalization" });
  expect(f.effects).not.toContain("commit end_turn");
});
