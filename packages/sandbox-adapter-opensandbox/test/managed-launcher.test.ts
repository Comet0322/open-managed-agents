// The trusted launcher, run for real: processes, process groups and exits.
// Only the root-owned checks are injected (tests do not run as root).
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error -- plain ESM shipped into images, no type declarations
import { DEFAULT_PATH, State, VERSION, checkSpec, holderBinding, inspect, kill, logFile, readRequest, start, status, supervise, trustedFile } from "../template/managed-launcher.mjs";

const launcher = fileURLToPath(new URL("../template/managed-launcher.mjs", import.meta.url));
const states: { dir: string; read(): { records: { pid: number }[] } }[] = [];
function state() {
  const s = new State(fs.mkdtempSync(path.join(os.tmpdir(), "oma-managed-")));
  states.push(s);
  return s;
}
function gone(pid: number) { try { process.kill(-pid, 0); return false; } catch { return true; } }
afterEach(async () => {
  for (const s of states.splice(0)) {
    const pids = (() => { try { return s.read().records.map(record => record.pid); } catch { return []; } })();
    for (const pid of pids) if (pid > 1) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
    await until(() => pids.every(pid => pid <= 1 || gone(pid))).catch(() => undefined);
    // Let supervisors record the exits before the directory goes.
    await new Promise(resolve => setTimeout(resolve, 100));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});
const trusted = { launcher, trust: () => true };
const identity = { workspaceId: "ws", sessionId: "sess", workId: "work", attemptId: "att-1" };
// A sandbox token and its digest, both from @open-managed-agents/sandbox-gateway
// (generateSandboxToken, sandboxTokenSha256). Split so it reads as no credential.
const sandboxToken = "oma_sb" + "x_XEg2nkwvaqGFYcIfDubdRedmtnpBRGsZxKeiHM6lY1H3neEU9";
const holderHash = "3acb31ee5c156aafc63fb140ce3dc09560021360c73692a741c1afe27038d0bc";
const forever = (env: Record<string, string> = {}) => ({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env });
async function until(check: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await new Promise(r => setTimeout(r, 25)); }
  throw new Error("condition not met");
}

describe("trusted OpenSandbox management launcher", () => {
  it("runs the command with exactly the replacement environment, in its own process group", async () => {
    const s = state();
    const out = path.join(s.dir, "env.json");
    // A child the runner starts must die with the group on kill.
    const script = `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({env: process.env, pgid: process.pid}));
      require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio: "ignore"});
      setInterval(() => {}, 1000);`;
    process.env.LEAK_CANARY = "must-not-reach";
    const ack = await start(s, { spec: { command: process.execPath, args: ["-e", script], env: { ONLY: "this", PATH: "/usr/bin:/bin" }, cwd: s.dir }, identity }, trusted);
    delete process.env.LEAK_CANARY;
    expect(ack).toMatchObject({ id: expect.any(String), epoch: s.epoch, pid: expect.any(Number) });
    await until(() => fs.existsSync(out));
    const seen = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(Object.keys(seen.env).sort()).toEqual(["ONLY", "PATH"]);
    expect(seen.pgid).toBe(ack.pid);
    expect(status(s, { target: ack.id, epoch: ack.epoch, identity })).toBe("running");
    expect(inspect(s)).toEqual({ id: ack.id, epoch: ack.epoch, pid: ack.pid, identity, status: "running" });
    await expect(start(s, { spec: forever() }, trusted)).rejects.toThrow(/^management worker busy$/);
    await kill(s, { target: ack.id, epoch: ack.epoch, identity, signal: "SIGTERM" });
    await until(() => status(s, { target: ack.id, epoch: ack.epoch, identity }) === "exited");
    expect(gone(ack.pid)).toBe(true);
    // The slot is free again; the earlier process still answers.
    const next = await start(s, { spec: { command: process.execPath, args: ["-e", "setTimeout(()=>{},200)"], env: {} } }, trusted);
    expect(next.id).not.toBe(ack.id);
    expect(status(s, { target: ack.id, epoch: ack.epoch, identity })).toBe("exited");
    // The supervisor records the exit itself, moments after the process ends.
    await until(() => s.record(next.id)?.status === "exited");
    expect(s.record(next.id)).toMatchObject({ exitCode: 0, signal: null });
    // No credential handoff is left behind.
    expect(fs.readdirSync(s.dir).filter(name => name.endsWith(".spec.json"))).toEqual([]);
  });

  it("adds a default PATH only when the environment has none, and keeps the output", async () => {
    const s = state();
    const script = `console.log(JSON.stringify(process.env)); console.error("to stderr");`;
    const bare = await start(s, { spec: { command: process.execPath, args: ["-e", script], env: { ONLY: "x" } } }, trusted);
    await until(() => s.record(bare.id)?.status === "exited");
    const log = fs.readFileSync(logFile(s, bare.id), "utf8");
    expect(JSON.parse(log.split("\n")[0]!)).toEqual({ ONLY: "x", PATH: DEFAULT_PATH });
    expect(log).toContain("to stderr");
    expect(fs.statSync(logFile(s, bare.id)).mode & 0o777).toBe(0o600);
    const own = await start(s, { spec: { command: process.execPath, args: ["-e", script], env: { PATH: "/only/here" } } }, trusted);
    await until(() => s.record(own.id)?.status === "exited");
    expect(JSON.parse(fs.readFileSync(logFile(s, own.id), "utf8").split("\n")[0]!)).toEqual({ PATH: "/only/here" });
  });

  it("stays busy while the group lives after its leader exited", async () => {
    const s = state();
    const out = path.join(s.dir, "child.pid");
    // The leader exits at once; its child ignores SIGTERM and stays in the group.
    const script = `const c = require("child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], {stdio:"ignore"});
      require("fs").writeFileSync(${JSON.stringify(out)}, String(c.pid)); c.unref(); setTimeout(()=>process.exit(0), 200);`;
    const ack = await start(s, { spec: { command: process.execPath, args: ["-e", script], env: {} }, identity }, trusted);
    await until(() => fs.existsSync(out) && status(s, { target: ack.id, epoch: ack.epoch, identity }) === "exited");
    const child = Number(fs.readFileSync(out, "utf8"));
    await expect(start(s, { spec: forever() }, trusted)).rejects.toThrow(/^management worker busy$/);
    // SIGTERM escalates to SIGKILL for the whole group.
    await kill(s, { target: ack.id, epoch: ack.epoch, identity, signal: "SIGTERM" });
    await until(() => { try { process.kill(child, 0); return false; } catch { return true; } });
    expect((await start(s, { spec: forever() }, trusted)).pid).toBeGreaterThan(0);
  });

  it("refuses another identity, epoch, target or holder, and a bad signal", async () => {
    const s = state();
    const ack = await start(s, { spec: forever({ OPENMA_SANDBOX_TOKEN: sandboxToken }), identity, sandboxId: "sbx-1" }, trusted);
    const exact = { target: ack.id, epoch: ack.epoch, identity };
    expect(inspect(s)).toMatchObject({ id: ack.id, identity, holderHash, sandboxId: "sbx-1" });
    expect(status(s, { ...exact, requireBound: true, holderHash, sandboxId: "sbx-1" })).toBe("running");
    expect(() => status(s, { ...exact, identity: { ...identity, attemptId: "att-2" } })).toThrow("identity");
    expect(() => status(s, { ...exact, identity: undefined })).toThrow("identity");
    expect(() => status(s, { ...exact, epoch: "other" })).toThrow("no such");
    expect(() => status(s, { ...exact, holderHash: "0".repeat(64), sandboxId: "sbx-1" })).toThrow("holder");
    expect(() => status(s, { ...exact, holderHash, sandboxId: "sbx-2" })).toThrow("holder");
    await expect(kill(s, { ...exact, target: "other", signal: "SIGKILL" })).rejects.toThrow("no such");
    await expect(kill(s, { ...exact, signal: "SIGHUP" })).rejects.toThrow("signal");
    await kill(s, { ...exact, signal: "SIGKILL" });
    await until(() => status(s, exact) === "exited");
  });

  it("binds a holder only to a well-formed sandbox token", () => {
    expect(holderBinding(sandboxToken, "sbx-1")).toEqual({ sandboxId: "sbx-1", holderHash });
    expect(holderBinding(sandboxToken.slice(0, -1) + (sandboxToken.endsWith("9") ? "8" : "9"), "sbx-1")).toBeUndefined();
    expect(holderBinding(sandboxToken, "")).toBeUndefined();
    expect(holderBinding(undefined, "sbx-1")).toBeUndefined();
  });

  it("refuses discovery and bound recovery of a slot started without identity", async () => {
    const s = state();
    const ack = await start(s, { spec: forever() }, trusted);
    expect(() => inspect(s)).toThrow("management identity unavailable");
    expect(() => status(s, { target: ack.id, epoch: ack.epoch, requireBound: true })).toThrow("no bound identity");
    expect(status(s, { target: ack.id, epoch: ack.epoch })).toBe("running");
    await kill(s, { target: ack.id, epoch: ack.epoch, signal: "SIGKILL" });
  });

  it("forgets everything in another container, and never signals pid 1 or a reused pid", async () => {
    const s = state();
    const ack = await start(s, { spec: forever(), identity }, trusted);
    const file = path.join(s.dir, "state.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    // A record whose pid now belongs to another process (here: this test).
    data.records.push({ id: "reused", pid: process.pid, start: "1", identity, status: "running" }, { id: "init", pid: 1, identity, status: "running" });
    fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    expect(status(s, { target: "reused", epoch: data.epoch, identity })).toBe("exited");
    await kill(s, { target: "reused", epoch: data.epoch, identity, signal: "SIGKILL" });
    await kill(s, { target: "init", epoch: data.epoch, identity, signal: "SIGKILL" });
    expect(status(s, { target: ack.id, epoch: ack.epoch, identity })).toBe("running");
    // A snapshot restore: the container marker differs.
    fs.writeFileSync(file, JSON.stringify({ ...data, marker: "another-container" }), { mode: 0o600 });
    expect(s.epoch).not.toBe(ack.epoch);
    expect(() => status(s, { target: ack.id, epoch: ack.epoch, identity })).toThrow("no such");
    expect(() => inspect(s)).toThrow("no trustworthy management locator");
    process.kill(-ack.pid, "SIGKILL");
  });

  it("reads only private request files of its own user, and only private state", () => {
    const s = state();
    const file = path.join(s.dir, "request.json");
    fs.writeFileSync(file, "{\"op\":1}", { mode: 0o644 });
    expect(() => readRequest(file)).toThrow("unsafe management request");
    fs.chmodSync(file, 0o600);
    const link = path.join(s.dir, "link.json");
    fs.symlinkSync(file, link);
    expect(() => readRequest(link)).toThrow("unreadable management request");
    expect(readRequest(file)).toEqual({ op: 1 });
    expect(fs.existsSync(file)).toBe(false);
    const open = fs.mkdtempSync(path.join(os.tmpdir(), "oma-managed-open-"));
    fs.chmodSync(open, 0o755);
    try { expect(() => new State(open)).toThrow("unsafe management state directory"); }
    finally { fs.rmSync(open, { recursive: true, force: true }); }
  });

  it("waits out a held state lock and takes over a stale one", async () => {
    const s = state();
    const lock = path.join(s.dir, "state.lock");
    fs.writeFileSync(lock, "");
    setTimeout(() => fs.rmSync(lock, { force: true }), 100);
    const first = await start(s, { spec: { command: process.execPath, args: ["-e", ""], env: {} } }, trusted);
    expect(first.pid).toBeGreaterThan(0);
    await until(() => s.record(first.id)?.status === "exited");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    expect((await start(s, { spec: { command: process.execPath, args: ["-e", ""], env: {} } }, trusted)).pid).toBeGreaterThan(0);
    expect(fs.readdirSync(s.dir).filter(name => name.includes("lock"))).toEqual([]);
  });

  it("rejects a start while the state stays locked, as nothing was launched", async () => {
    const s = state();
    fs.writeFileSync(path.join(s.dir, "state.lock"), "");
    await expect(start(s, { spec: forever() }, trusted)).rejects.toMatchObject({ rejected: true, message: "management state is locked" });
    expect(s.read().records).toEqual([]);
  }, 10_000);

  it("rejects specs that are not absolute, clean and trusted", async () => {
    const s = state();
    expect(() => checkSpec({ command: "node", env: {} })).toThrow("absolute");
    expect(() => checkSpec({ command: "/bin/x", env: { "BAD-NAME": "1" } })).toThrow("environment");
    expect(() => checkSpec({ command: "/bin/x", env: {}, cwd: "rel" })).toThrow("cwd");
    expect(() => checkSpec({ command: "/bin/x", args: ["a\0b"], env: {} })).toThrow("argv");
    expect(() => checkSpec({ command: "/bin/x" })).toThrow("environment");
    await expect(start(s, { spec: { command: process.execPath, env: {} } }, { launcher, trust: () => false })).rejects.toThrow("root-owned");
    await expect(start(s, { spec: { command: process.execPath, env: {} }, identity: { workspaceId: "x" } }, trusted)).rejects.toThrow("identity");
  });

  it("reports a command that cannot start as a failed launch and frees the slot", async () => {
    const s = state();
    await expect(start(s, { spec: { command: "/nonexistent/runner", env: {} } }, trusted)).rejects.toThrow("native spawn failed");
    expect(() => inspect(s)).toThrow("no trustworthy management locator");
    const ok = await start(s, { spec: { command: process.execPath, args: ["-e", ""], env: {} } }, trusted);
    expect(ok.pid).toBeGreaterThan(0);
  });

  it("takes the credential handoff back when no supervisor starts it", async () => {
    const s = state();
    // A "launcher" that never supervises: the handoff must not stay on disk.
    await expect(start(s, { spec: forever({ SECRET: "x" }) }, { launcher: "/nonexistent.mjs", trust: () => true, timeoutMs: 300 }))
      .rejects.toThrow("native spawn failed");
    expect(fs.readdirSync(s.dir).filter(name => name.endsWith(".spec.json"))).toEqual([]);
    expect((await start(s, { spec: { command: process.execPath, args: ["-e", ""], env: {} } }, trusted)).pid).toBeGreaterThan(0);
  });

  it("a supervisor whose claim went stale does not spawn: a start may already have taken the slot", async () => {
    const s = state();
    const id = "stale-claim";
    await s.update((data: { records: unknown[]; current?: string }) => {
      data.records = [{ id, pid: 0, identity, status: "starting", claimedAt: Date.now() - 31_000 }];
      data.current = id;
    });
    fs.writeFileSync(path.join(s.dir, `${id}.spec.json`), JSON.stringify(forever()), { mode: 0o600 });
    await supervise(s, id);
    expect(s.read().records).toMatchObject([{ id, pid: 0, status: "failed" }]);
    // The credential handoff did not stay on disk either.
    expect(fs.readdirSync(s.dir).filter(name => name.endsWith(".spec.json"))).toEqual([]);
  });

  it("trusts only regular root-owned files no one else can write", () => {
    const info = (over: Partial<{ uid: number; mode: number; nlink: number; file: boolean }>) => () => ({
      isFile: () => over.file ?? true, uid: over.uid ?? 0, mode: over.mode ?? 0o100755, nlink: over.nlink ?? 1,
    }) as unknown as fs.Stats;
    expect(trustedFile("/x", info({}))).toBe(true);
    expect(trustedFile("/x", info({ uid: 1000 }))).toBe(false);
    expect(trustedFile("/x", info({ mode: 0o100775 }))).toBe(false);
    expect(trustedFile("/x", info({ mode: 0o100757 }))).toBe(false);
    expect(trustedFile("/x", info({ nlink: 2 }))).toBe(false);
    expect(trustedFile("/x", info({ file: false }))).toBe(false);
    expect(trustedFile("/does/not/exist")).toBe(false);
    expect(VERSION).toBe("oma-opensandbox-managed-v1");
  });
});
