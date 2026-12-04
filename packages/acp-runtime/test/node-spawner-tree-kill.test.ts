// An agent's tools may run in sessions of their own (Claude Code's Bash tool
// uses setsid), out of reach of a process-group signal, ignore SIGTERM, or be
// orphaned background jobs. Killing the agent through NodeSpawner must still
// end them (OMA fork patch of @openma/common).
import { describe, expect, it } from "vitest";
import { NodeSpawner } from "@open-managed-agents/acp-runtime/node-spawner";

const alive = (pid: number) => {
  try { process.kill(pid, 0); } catch { return false; }
  // A zombie (killed, not yet reaped by its new parent) is dead.
  try { return !/\) [ZX] /.test(require("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
};
const gone = async (pid: number, ms = 5_000) => {
  for (let i = 0; i < ms / 50 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 50));
  return !alive(pid);
};

/** Spawns an "agent" running `script`, which prints a tool's pid on its first line. */
async function agentWithTool(script: string) {
  const agent = await new NodeSpawner().spawn({ command: process.execPath, args: ["-e", script] });
  const reader = agent.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
  reader.releaseLock();
  const tool = Number(text.trim().split("\n")[0]);
  expect(alive(tool)).toBe(true);
  return { agent, tool };
}

const spawnTool = (sh: string, detached: boolean) => `
  const c = require("child_process").spawn("sh", ["-c", ${JSON.stringify(sh)}], { detached: ${detached}, stdio: ["ignore", "pipe", "ignore"] });
  c.stdout.once("data", d => process.stdout.write(String(d).trim().split("\\n")[0] + "\\n"));`;

describe.runIf(process.platform === "linux")("NodeSpawner kill", () => {
  it("ends descendants that left the agent's process group and session", async () => {
    const { agent, tool } = await agentWithTool(`
      const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
      process.stdout.write(String(c.pid) + "\\n"); setInterval(()=>{},1000);`);
    await agent.kill("SIGTERM");
    await agent.exited;
    expect(await gone(tool)).toBe(true);
  });

  it("kills a tool in its own session that ignores SIGTERM, though the agent exits on it", async () => {
    const { agent, tool } = await agentWithTool(spawnTool("trap '' TERM; echo $$; exec sleep 300", true) + "setInterval(()=>{},1000);");
    const started = Date.now();
    await agent.kill("SIGTERM");
    await agent.exited;
    expect(await gone(tool)).toBe(true);
    // SIGTERM, then SIGKILL after the grace: well under the tool's 300 s.
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("kills an orphaned background job whose setsid shell already exited", async () => {
    const { agent, tool } = await agentWithTool(spawnTool("sleep 300 & echo $!", true) + "setInterval(()=>{},1000);");
    // The shell is gone and the job reparented: no parent walk finds it.
    await agent.kill("SIGTERM");
    await agent.exited;
    expect(await gone(tool)).toBe(true);
  });

  it("kills a tool left behind by an agent that has already exited", async () => {
    const { agent, tool } = await agentWithTool(spawnTool("trap '' TERM; echo $$; exec sleep 300", true) + "setTimeout(() => process.exit(0), 200);");
    await agent.exited;
    expect(alive(tool)).toBe(true);
    await agent.kill("SIGTERM");
    expect(await gone(tool)).toBe(true);
  });

  it("never signals an unrelated process", async () => {
    const bystander = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const { agent } = await agentWithTool(spawnTool("echo $$; exec sleep 300", true) + "setInterval(()=>{},1000);");
      await agent.kill("SIGTERM");
      await agent.exited;
      expect(alive(bystander.pid)).toBe(true);
    } finally { bystander.kill("SIGKILL"); }
  });
});
