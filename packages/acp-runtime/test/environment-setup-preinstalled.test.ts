// A `registry:` agent whose pinned harness the image already carries uses
// the installed launcher from OPENMA_ACP_HARNESSES instead of installing it.
import { describe, expect, it, vi } from "vitest";
import { assertPreparedEnvironmentAcp, prepareEnvironmentAcp } from "../src/environment-setup";

const installed = { id: "claude-acp", version: "0.94.0", command: "/usr/local/bin/node", args: ["/usr/local/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"] };
const runtime = () => ({ exec: vi.fn(async () => { throw new Error("no install may run"); }) }) as never;

describe("prepareEnvironmentAcp with a preinstalled registry harness", () => {
  it("launches the inventory entry with the same id and pinned version, without installing", async () => {
    const run = runtime();
    const prepared = await prepareEnvironmentAcp({ sessionId: "s", agent: { registry: "claude-acp@0.94.0" }, installedHarnesses: JSON.stringify([installed]), runtime: run });
    expect(prepared).toEqual({ harness: { id: "claude-acp", version: "0.94.0" }, inventory: JSON.stringify([installed]), launch: { command: installed.command, args: installed.args } });
    expect((run as unknown as { exec: ReturnType<typeof vi.fn> }).exec).not.toHaveBeenCalled();
    expect(assertPreparedEnvironmentAcp(prepared, { id: "claude-acp", version: "0.94.0" })).toBe(prepared);
  });

  it("still installs when the inventory has the id at another version, or not at all", async () => {
    for (const inventory of [[{ ...installed, version: "0.93.0" }], [{ ...installed, id: "other-acp" }], undefined]) {
      const run = runtime();
      await expect(prepareEnvironmentAcp({ sessionId: "s", agent: { registry: "claude-acp@0.94.0" },
        ...(inventory ? { installedHarnesses: JSON.stringify(inventory) } : {}), runtime: run })).rejects.toThrow("no install may run");
    }
  });

  it("refuses an inventory that lists the pinned harness twice (the inventory parser)", async () => {
    await expect(prepareEnvironmentAcp({ sessionId: "s", agent: { registry: "claude-acp@0.94.0" },
      installedHarnesses: JSON.stringify([installed, { ...installed, command: "/opt/other/node" }]), runtime: runtime() })).rejects.toThrow("duplicate identity");
  });
});
