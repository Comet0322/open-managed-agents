// Environment Work places the Session's file resources itself (the harness
// runs in the sandbox, so the host's prepareInputs never runs), and a file it
// cannot place is reported as a Session warning instead of being dropped.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NodeManagedSessionInputPreparer } from "../../../packages/control-plane-node/src/lib/node-managed-session-inputs.js";
import { NodeSessionSandboxes, type NodeSessionSandboxOptions } from "../../../packages/control-plane-node/src/lib/node-session-sandbox.js";

const bytes = (value: string) => new TextEncoder().encode(value);
const file = (fileId: string, mountPath?: string) => ({ id: `res_${fileId}`, type: "file", fileId, ...(mountPath === undefined ? {} : { mountPath }) });

function preparer(found: Record<string, string>) {
  return new NodeManagedSessionInputPreparer({
    files: { downloadFile: async ({ fileId }: { fileId: string }) => fileId in found
      ? { type: "found", file: { content: bytes(found[fileId]!) } } : { type: "not_found" } },
  } as never);
}

/** A sandbox over the local filesystem: a real shell answers exec. */
function localSandbox(onWrite?: (path: string) => void) {
  return {
    exec: async (command: string) => execFileSync("sh", ["-c", command], { encoding: "utf8" }),
    writeFileBytes: async (path: string, data: Uint8Array) => {
      onWrite?.(path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      return path;
    },
  };
}

describe("placeFiles", () => {
  it("leaves a path that already exists: a second Work keeps the agent's edit", async () => {
    const root = mkdtempSync(join(tmpdir(), "oma-files-"));
    try {
      const target = join(root, "data/attachments/it's report.csv");
      const files = { resources: [file("f1", target)] } as never;
      const place = () => preparer({ f1: "original" }).placeFiles({ sandbox: localSandbox(), session: files });
      expect(await place()).toEqual([]);
      expect(readFileSync(target, "utf8")).toBe("original");
      writeFileSync(target, "edited by the agent");
      // The next Work in the same sandbox (or a restored one) places again.
      expect(await place()).toEqual([]);
      expect(readFileSync(target, "utf8")).toBe("edited by the agent");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("reports a path it cannot check instead of writing blind", async () => {
    const sandbox = { exec: async () => "", writeFileBytes: async (path: string) => path };
    expect(await preparer({ f1: "x" }).placeFiles({ sandbox, session: { resources: [file("f1", "/data/a.png")] } as never }))
      .toEqual([{ fileId: "f1", mountPath: "/data/a.png", error: "could not check whether the path exists" }]);
  });

  it("writes each file at its mount path, the default one included, and nothing else", async () => {
    const written = new Map<string, string>();
    const sandbox = { exec: async () => "OMA_PATH_ABSENT\n", writeFileBytes: async (path: string, data: Uint8Array) => { written.set(path, new TextDecoder().decode(data)); return path; } };
    const failures = await preparer({ f1: "png bytes", f2: "notes" }).placeFiles({ sandbox, session: { resources: [
      file("f1", "/data/attachments/e2e-probe.png"), file("f2"),
      { id: "res_repo", type: "github_repository", url: "https://example.test/r.git" },
    ] } as never });
    expect(failures).toEqual([]);
    expect([...written]).toEqual([["/data/attachments/e2e-probe.png", "png bytes"], ["/mnt/session/uploads/f2", "notes"]]);
  });

  it("tries every file and returns each one it could not place, with why", async () => {
    const written: string[] = [];
    const sandbox = { exec: async () => "OMA_PATH_ABSENT\n", writeFileBytes: async (path: string) => {
      if (path.startsWith("/data/")) throw new Error("mkdir /data: permission denied");
      written.push(path); return path;
    } };
    const failures = await preparer({ f1: "a", f3: "c" }).placeFiles({ sandbox, session: { resources: [
      file("f1", "/data/attachments/a.png"), file("f2", "/workspace/b.txt"), file("f3", "/workspace/c.txt"),
    ] } as never });
    expect(failures).toEqual([
      { fileId: "f1", mountPath: "/data/attachments/a.png", error: "mkdir /data: permission denied" },
      { fileId: "f2", mountPath: "/workspace/b.txt", error: "the file was not found" },
    ]);
    expect(written).toEqual(["/workspace/c.txt"]);
  });
});

describe("NodeSessionSandbox.placeWorkFiles", () => {
  const context = (resources: unknown[]) => ({
    workspaceId: "ws_1",
    session: { id: "sess_1", resources, vaultIds: [], agent: { id: "agent", version: 1 } },
    environment: { id: "env_1", config: { type: "cloud", networking: { type: "unrestricted" } } },
  }) as unknown as Parameters<NodeSessionSandboxes["build"]>[0];

  function setup(placeWorkFiles?: NonNullable<NodeSessionSandboxOptions["storage"]["placeWorkFiles"]>, withSessionWarning = true) {
    const warnings: string[] = [];
    const infos: string[] = [];
    const sessionWarnings: Array<{ source: string; message: string }> = [];
    const options = {
      createV1: async () => { throw new Error("no sandbox in this test"); },
      storage: { attach: async () => {}, synchronize: async () => {}, ...(placeWorkFiles ? { placeWorkFiles } : {}) },
      substitutions: async () => [], token: async () => "t", relay: () => null, isFenceActive: async () => true,
      idlePauseMs: 60_000,
      warn: (message: string) => { warnings.push(message); },
      info: (message: string) => { infos.push(message); },
      ...(withSessionWarning ? { sessionWarning: async (_context: unknown, source: string, message: string) => { sessionWarnings.push({ source, message }); } } : {}),
    } as unknown as NodeSessionSandboxOptions;
    return { warnings, infos, sessionWarnings, sandboxes: new NodeSessionSandboxes(options) };
  }

  it("reports every file it could not place as one Session warning, and logs it", async () => {
    const t = setup(async () => [{ fileId: "f1", mountPath: "/data/attachments/e2e-probe.png", error: "mkdir /data: permission denied" }]);
    const failures = await t.sandboxes.build(context([file("f1", "/data/attachments/e2e-probe.png")])).placeWorkFiles();
    expect(failures).toHaveLength(1);
    expect(t.sessionWarnings).toEqual([{ source: "session_resources",
      message: "File resource f1 could not be placed at /data/attachments/e2e-probe.png: mkdir /data: permission denied" }]);
    expect(t.infos).toEqual([expect.stringContaining("session_resource_unplaced File resource f1")]);
    expect(t.warnings).toEqual([]);
  });

  it("without a sessionWarning hook, reports through the host's warn hook", async () => {
    const t = setup(async () => [{ fileId: "f1", mountPath: "/data/a.png", error: "denied" }], false);
    await t.sandboxes.build(context([file("f1", "/data/a.png")])).placeWorkFiles();
    expect(t.warnings).toEqual(["session_resource_unplaced File resource f1 could not be placed at /data/a.png: denied"]);
  });

  it("reports an unplaced file once per sandbox, not on every Work", async () => {
    const t = setup(async () => [{ fileId: "f1", mountPath: "/data/a.png", error: "denied" }]);
    const ctx = context([file("f1", "/data/a.png")]);
    for (const runtimeId of ["rt_1", "rt_1", "rt_2"]) {
      const sandbox = t.sandboxes.build(ctx);
      sandbox.runtimeHandle = () => ({ provider: "test", runtimeId });
      expect(await sandbox.placeWorkFiles()).toHaveLength(1);
    }
    // Two sandboxes, two warnings: the second Work in rt_1 says nothing new.
    expect(t.sessionWarnings).toHaveLength(2);
  });

  it("says so when the host cannot place files at all", async () => {
    const t = setup();
    await t.sandboxes.build(context([file("f1", "/data/a.png")])).placeWorkFiles();
    expect(t.sessionWarnings).toEqual([{ source: "session_resources",
      message: "File resource f1 could not be placed at /data/a.png: this host cannot place file resources for Environment Work" }]);
  });

  it("does nothing, and warns nothing, for a Session without files", async () => {
    let called = false;
    const t = setup(async () => { called = true; return []; });
    expect(await t.sandboxes.build(context([])).placeWorkFiles()).toEqual([]);
    expect(called).toBe(false);
    expect(t.sessionWarnings).toEqual([]);
  });
});
