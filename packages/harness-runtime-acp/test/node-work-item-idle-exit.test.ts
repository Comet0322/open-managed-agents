import { expect, it } from "vitest";
import { createNodeManagedAcpWorkItemRunner } from "../src/node-work-item.js";
import { noticeWorkIdleExit } from "../src/work-stop-notice.js";
import { buildWorkFinalizationRoutes } from "../../http-routes/src/work-finalization.js";
import { WorkFinalizationApplication } from "../../managed-agents-application/src/work-finalization/application.js";

const environment = { ANTHROPIC_ENVIRONMENT_ID:"env",ANTHROPIC_SESSION_ID:"s",ANTHROPIC_WORK_ID:"work",OPENMA_HARNESS_ID:"test",ANTHROPIC_WORK_SECRET:Buffer.from(JSON.stringify({sessions_token:"scoped",api_base_url:"https://host"})).toString("base64url") };

/** A resident runner whose harness ends cleanly, after an idle exit or not. */
function fixture(idleExit: boolean) {
  const effects: string[] = [];
  const app = new WorkFinalizationApplication({ persistence: {
    inspect: async () => ({ type: "current", consumed: false, revision: 3, terminal: null }),
    commit: async () => { throw Error("unexpected commit"); },
  }, host: { prepare: async () => { throw Error("unexpected checkpoint"); }, publish: async () => ({ type: "published" }) } });
  const routes = buildWorkFinalizationRoutes({ authenticate: async () => ({ workspaceId:"ws",environmentId:"env",sessionId:"s",workId:"work",generation:2,holder:"holder" }), applicationFor: async () => app });
  const fetch: typeof globalThis.fetch = async (raw, init) => {
    const req = new Request(raw, init); const action = new URL(req.url).pathname.split("/").at(-1)!;
    if (action === "startup-boundary") return Response.json({ revision: 3 });
    return routes.fetch(new Request(req.url.replace("/v1/oma/sessions", ""), req));
  };
  const runner = createNodeManagedAcpWorkItemRunner({ environment, fetch,
    recovery: { resolveTurn: async () => "turn" },
    supervisorFactory: () => ({ serve: async () => {}, resolveHarness: async () => ({ start: async () => {
      effects.push("start");
      // The coordinator's notice comes before the control stream completes.
      if (idleExit) noticeWorkIdleExit();
      return { completed: Promise.resolve({ exitCode: 0 }), drain: async () => { effects.push("drain"); }, stop: async () => { effects.push("stop-model"); } };
    } }) }),
    lifecycleClient: { ack: async () => ({}), heartbeat: async () => ({ last_heartbeat:"one",lease_extended:true,state:"running",ttl_seconds:90 }),
      stop: async (_id: string, query: { force?: boolean }) => { effects.push(`work-stop force=${String(query.force)}`); return {}; } },
    scheduler: { sleep: async (_ms, signal) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) },
  });
  return { runner, effects };
}

it("a resident runner whose harness simply ends leaves its Work for the next input", async () => {
  const f = fixture(false);
  await f.runner.run();
  expect(f.effects).toEqual(["start", "drain"]);
});

it("an idle exit ends the Work, so the host may pause the sandbox", async () => {
  const f = fixture(true);
  await f.runner.run();
  expect(f.effects).toEqual(["start", "drain", "work-stop force=true"]);
});
