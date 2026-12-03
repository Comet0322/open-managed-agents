import { describe, expect, it, vi } from "vitest";
import { WorkFinalizationApplication } from "../src/work-finalization/application";
import type {
  WorkFinalizationPersistencePort,
  WorkTerminalReceipt,
  WorkTurnState,
} from "../src/work-finalization/ports";

const claim = {
  workspaceId: "workspace",
  environmentId: "environment",
  sessionId: "session",
  workId: "work",
  generation: 1,
  holder: "holder",
};
const terminal: WorkTerminalReceipt = {
  eventId: "terminal-event",
  turnId: "turn",
  workId: claim.workId,
  generation: claim.generation,
  revision: 3,
  stopReason: { type: "end_turn" },
};

describe("WorkFinalizationApplication", () => {
  it("accepts same-turn revision advances while publishing a terminal", async () => {
    let revision = 3;
    const persistence: WorkFinalizationPersistencePort = {
      async inspect(): Promise<WorkTurnState> {
        return { type: "current", revision, consumed: true, terminal };
      },
      async commit() {
        throw new Error("commit is not used by publish");
      },
    };
    let hostSawCurrent = false;
    const app = new WorkFinalizationApplication({
      persistence,
      host: {
        async prepare() {
          throw new Error("prepare is not used by publish");
        },
        async publish(scope) {
          revision = 4;
          hostSawCurrent = await scope.isCurrent();
          return { type: "published" };
        },
      },
    });

    await expect(app.publish({
      claim,
      turnId: terminal.turnId,
      revision: terminal.revision,
      terminalEventId: terminal.eventId,
    })).resolves.toMatchObject({ type: "published" });
    expect(hostSawCurrent).toBe(true);
  });

  it("logs why a checkpoint or publish failed instead of swallowing it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let terminalNow: WorkTerminalReceipt | null = null;
    const persistence: WorkFinalizationPersistencePort = {
      async inspect(): Promise<WorkTurnState> { return { type: "current", revision: 3, consumed: true, terminal: terminalNow }; },
      async commit() { throw new Error("not committed here"); },
    };
    const app = new WorkFinalizationApplication({
      persistence,
      host: {
        async prepare() { throw new Error("Trusted Work process reconnect unsupported by provider"); },
        async publish() { throw new TypeError("x".repeat(900)); },
      },
    });
    try {
      await expect(app.checkpoint({ claim, turnId: "turn", revision: 3 })).resolves.toEqual({ type: "failed", phase: "finalization" });
      terminalNow = terminal;
      await expect(app.publish({ claim, turnId: "turn", revision: 3, terminalEventId: terminal.eventId }))
        .resolves.toMatchObject({ type: "failed", phase: "finalization" });
      const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(logged[0]).toEqual({ op: "work.finalization.checkpoint_failed", session_id: "session", work_id: "work", generation: 1,
        turn_id: "turn", revision: 3, error_name: "Error", error_message: "Trusted Work process reconnect unsupported by provider" });
      expect(logged[1]).toMatchObject({ op: "work.finalization.publish_failed", error_name: "TypeError" });
      expect(logged[1].error_message).toHaveLength(500);
      // The holder is a claim secret: never logged.
      expect(JSON.stringify(logged)).not.toContain("holder");
    } finally { warn.mockRestore(); }
  });
});
