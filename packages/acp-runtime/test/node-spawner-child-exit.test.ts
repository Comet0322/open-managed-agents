// The Work runner feeds its ACP agent through NodeSpawner. An agent that
// exits early closes its stdin; a write in flight then fails with EPIPE.
// That must reach the writer as a clear error and the exit through
// `exited`, never as an unhandled 'error' event that ends the runner (OMA
// fork patch of @openma/common 0.14.0, patches/@openma__common@0.14.0.patch).
import { describe, expect, it } from "vitest";
import { NodeSpawner } from "@open-managed-agents/acp-runtime/node-spawner";

describe("NodeSpawner with an agent that exits early", () => {
  it("reports the exit and rejects writes instead of crashing the host", async () => {
    const uncaught: unknown[] = [];
    const record = (error: unknown) => { uncaught.push(error); };
    process.prependListener("uncaughtException", record);
    try {
      const child = await new NodeSpawner().spawn({ command: process.execPath, args: ["-e", "setTimeout(() => process.exit(127), 100)"] });
      const writer = child.stdin.getWriter();
      const chunk = new Uint8Array(64 * 1024).fill(0x61);
      const outcomes: string[] = [];
      let done = false;
      void child.exited.then(() => { setTimeout(() => { done = true; }, 200); });
      // Keep writing, as an ACP client sends requests, across the exit.
      while (!done) {
        await writer.write(chunk).then(() => outcomes.push("ok"), (error: Error) => outcomes.push(error.message));
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      expect(await child.exited).toMatchObject({ code: 127 });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(uncaught).toEqual([]);
      const failures = outcomes.filter(outcome => outcome !== "ok");
      expect(failures.length).toBeGreaterThan(0);
      for (const failure of failures) expect(failure).toMatch(/ACP agent process exited/);
    } finally {
      process.off("uncaughtException", record);
    }
  });
});
