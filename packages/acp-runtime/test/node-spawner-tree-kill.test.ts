// An agent's tools may run in sessions of their own (Claude Code's Bash tool
// uses setsid), out of reach of a process-group signal. Killing the agent
// through NodeSpawner must still end them (OMA fork patch of @openma/common).
import { describe, expect, it } from "vitest";
import { NodeSpawner } from "@open-managed-agents/acp-runtime/node-spawner";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.runIf(process.platform === "linux")("NodeSpawner kill", () => {
  it("ends descendants that left the agent's process group and session", async () => {
    // The "agent" starts a "tool" in a new session and reports its pid.
    const agent = await new NodeSpawner().spawn({ command: process.execPath, args: ["-e", `
      const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
      process.stdout.write(String(c.pid) + "\\n"); setInterval(()=>{},1000);` ] });
    const reader = agent.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) { const { value } = await reader.read(); text += new TextDecoder().decode(value); }
    const tool = Number(text.trim());
    expect(alive(tool)).toBe(true);
    await agent.kill("SIGTERM");
    await agent.exited;
    for (let i = 0; i < 40 && alive(tool); i++) await new Promise(resolve => setTimeout(resolve, 50));
    expect(alive(tool)).toBe(false);
  });
});
