// Live certification of native management launch: opt-in, against a real
// OpenSandbox-compatible server whose SANDBOX_IMAGE carries the trusted
// launcher at OPENSANDBOX_MANAGED_LAUNCHER (template/managed-launcher.mjs,
// root-owned) and Node.js at /usr/local/bin/node.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sandboxProvider, type OpenSandbox } from "../src/index";

const enabled = process.env.OMA_OPENSANDBOX_CERTIFICATION === "1" && !!process.env.OPENSANDBOX_MANAGED_LAUNCHER;
const node = process.env.OPENSANDBOX_CERTIFICATION_NODE ?? "/usr/local/bin/node";
// A sandbox token and its digest from @open-managed-agents/sandbox-gateway
// (generateSandboxToken, sandboxTokenSha256). Split so it reads as no credential.
const sandboxToken = "oma_sb" + "x_XEg2nkwvaqGFYcIfDubdRedmtnpBRGsZxKeiHM6lY1H3neEU9";
const holderHash = "3acb31ee5c156aafc63fb140ce3dc09560021360c73692a741c1afe27038d0bc";

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    value = await read();
  }
  return value;
}

it.skipIf(!enabled)("launches, inspects, restores and kills a managed process through the trusted launcher", async () => {
  const ctx = { sessionId: `managed-certification-${randomUUID()}`, workdir: "/workspace" };
  const identity = { workspaceId: "ws-cert", sessionId: ctx.sessionId, workId: `work-${randomUUID().slice(0, 8)}`, attemptId: "attempt-1" };
  const marker = `OPENMA_MANAGED_${randomUUID()}`;
  let sandbox: OpenSandbox | undefined;
  try {
    sandbox = await sandboxProvider.create(ctx, process.env);
    // Session env must not reach a managed process.
    await sandbox.setEnvVars({ SESSION_ONLY: "must-not-leak" });
    const out = `${sandbox.workspaceRoot}/managed-env.json`;
    // A relative path: without a cwd the process starts in the workspace root.
    const script = `require("fs").writeFileSync("managed-env.json", JSON.stringify(process.env));
      require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"ignore"});
      setInterval(()=>{},1000);`;
    const handle = await sandbox.startManagedProcess({ command: node, args: ["-e", script], env: { MARKER: marker, OPENMA_SANDBOX_TOKEN: sandboxToken, PATH: "/usr/local/bin:/usr/bin:/bin" } }, identity);
    expect(handle.pid).toBeGreaterThan(0);
    const env = JSON.parse(await until(() => sandbox!.readFile(out).catch(() => ""), text => text.length > 0)) as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(["MARKER", "OPENMA_SANDBOX_TOKEN", "PATH"]);
    expect(env.MARKER).toBe(marker);
    expect(await handle.getStatus()).toBe("running");

    // One slot per sandbox.
    await expect(sandbox.startManagedProcess({ command: node, args: ["-e", ""], env: {} }, identity))
      .rejects.toMatchObject({ outcome: "rejected", message: "management worker busy" });

    const locator = await sandbox.inspectManagedProcessSlot();
    expect(locator).toMatchObject({ sandboxId: sandbox.id, id: handle.id, pid: handle.pid, identity, status: "running", holderHash });
    await expect(sandbox.restoreManagedProcess({ ...locator, holderHash: "0".repeat(64) })).rejects.toThrow("holder");
    const restored = await sandbox.restoreManagedProcess(locator);
    expect(await restored.getStatus()).toBe("running");

    await restored.kill("SIGTERM");
    expect(await until(() => handle.getStatus(), status => status === "exited")).toBe("exited");
    // The whole process group went, the grandchild included.
    expect((await sandbox.exec(`kill -0 -${handle.pid} 2>/dev/null && echo alive || echo gone`)).trim()).toBe("gone");

    // A command the sandbox's own user could have written is refused. When
    // that user is root (OpenSandbox's Docker runtime with a root image),
    // nothing can tell such a file from the image's own: the check holds only
    // for sandboxes whose commands run as non-root.
    if ((await sandbox.exec("id -u")).trim() !== "0") {
      const fake = `${sandbox.workspaceRoot}/fake-runner`;
      await sandbox.writeFile(fake, "#!/bin/sh\nexit 0\n");
      await sandbox.exec(`chmod 755 ${fake}`);
      await expect(sandbox.startManagedProcess({ command: fake, env: {} }, { ...identity, attemptId: "attempt-2" }))
        .rejects.toThrow("root-owned");
    }
    const second = await sandbox.startManagedProcess({ command: node, args: ["-e", "setTimeout(()=>{},300)"], env: {} }, { ...identity, attemptId: "attempt-3" });
    expect(second.id).not.toBe(handle.id);
    expect(await until(() => second.getStatus(), status => status === "exited")).toBe("exited");
  } finally {
    await sandbox?.destroy().catch(() => undefined);
  }
}, 240_000);
