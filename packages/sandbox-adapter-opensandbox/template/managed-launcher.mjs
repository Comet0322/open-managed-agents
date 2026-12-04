#!/usr/bin/env node
// Trusted management launcher for OpenSandbox sandboxes (the counterpart of
// the E2B adapter's template/launcher.py). Bake it into the sandbox image,
// owned by root and writable by no one else, and name it in
// OPENSANDBOX_MANAGED_LAUNCHER. The adapter calls it through execd:
//
//   managed-launcher ready
//   managed-launcher <start|status|kill|inspect> <request.json>
//
// The request file is written owner-only by the adapter and removed here
// after reading. A start replaces the environment entirely before exec (no
// shell, no inherited variables; a default PATH only when it gives none),
// puts the process in its own process group, keeps its output in a private
// log and keeps a supervisor that records its exit. One management slot per
// sandbox; every operation names a process by its id and epoch (fresh for
// each container, a snapshot restore included), and its identity when one
// was bound. The contract is the E2B launcher's: a busy slot answers exactly
// "management worker busy", a start binds the holder (SHA-256 of
// OPENMA_SANDBOX_TOKEN's random part) and the sandbox id into the locator,
// and SIGTERM escalates to SIGKILL.
//
// Unlike E2B's root daemon, this launcher keeps its state in files, owned by
// the user it runs as and refused when anyone else could have made them.
// Like the E2B launcher it proves launch integrity, not secrecy: code in the
// sandbox runs as the same user and can read (and rewrite) those files.
// Provider isolation remains external.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = "oma-opensandbox-managed-v1";
export const BUSY = "management worker busy";
const STATE_DIR = process.env.OMA_MANAGED_STATE_DIR || "/tmp/oma-managed-state";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IDENTITY_KEYS = ["workspaceId", "sessionId", "workId", "attemptId"];
const STALE_MS = 30_000;
const KEEP = 32; // past processes kept answerable, as E2B keeps its children
// The only variable a start adds, and only when its environment has none:
// without it `#!/usr/bin/env node` and every shell lookup fail.
export const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const MAX_LOG = 8 << 20;

function fail(message) { return Object.assign(new Error(message), { rejected: true }); }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A file the sandbox's user cannot have replaced: regular, root-owned,
 * writable by no one else, one link. */
export function trustedFile(file, stat = fs.statSync) {
  let info;
  try { info = stat(file); } catch { return false; }
  return info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0 && info.nlink === 1;
}

/** Owned by this user, private, and not reached through a symlink. */
function ownPrivate(info) {
  return info.uid === process.geteuid() && (info.mode & 0o077) === 0;
}

/** Reads and removes an owner-only request file that nobody else made. */
export function readRequest(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch { throw fail("unreadable management request"); }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || !ownPrivate(info)) throw fail("unsafe management request");
    fs.unlinkSync(file);
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally { fs.closeSync(fd); }
}

const TOKEN = /^oma_sbx_([0-9A-Za-z]{43})([0-9A-Za-z]{6})$/;
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(text) {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(text)) crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
/** The holder a start binds: the sandbox token's digest, as the control
 * plane's sandboxTokenSha256 computes it, with the sandbox id. */
export function holderBinding(token, sandboxId) {
  if (typeof token !== "string" || typeof sandboxId !== "string" || !sandboxId) return undefined;
  const match = TOKEN.exec(token);
  if (!match) return undefined;
  let value = crc32("oma_sbx_" + match[1]);
  let checksum = "";
  for (let i = 0; i < 6; i++) { checksum = ALPHABET[value % 62] + checksum; value = Math.floor(value / 62); }
  if (checksum !== match[2]) return undefined;
  return { sandboxId, holderHash: createHash("sha256").update(match[1]).digest("hex") };
}

export function checkSpec(spec) {
  if (!spec || typeof spec !== "object") throw fail("management spec required");
  const { command, args = [], env, cwd } = spec;
  if (typeof command !== "string" || !command.startsWith("/") || command.includes("\0")) throw fail("absolute management command required");
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0"))) throw fail("absolute management cwd required");
  if (!Array.isArray(args) || args.some(arg => typeof arg !== "string" || arg.includes("\0"))) throw fail("invalid management argv");
  if (!env || typeof env !== "object" || Array.isArray(env)) throw fail("replacement environment required");
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME.test(name) || typeof value !== "string" || value.includes("\0")) throw fail("invalid replacement environment");
  }
  return { command, args: [...args], env: { ...env }, ...(cwd === undefined ? {} : { cwd }) };
}

export function checkIdentity(identity) {
  if (identity === undefined) return undefined;
  if (!identity || typeof identity !== "object" || Object.keys(identity).length !== IDENTITY_KEYS.length
    || IDENTITY_KEYS.some(key => typeof identity[key] !== "string" || !identity[key].length || identity[key].length > 256 || identity[key].includes("\0"))) {
    throw fail("invalid management identity");
  }
  return Object.fromEntries(IDENTITY_KEYS.map(key => [key, identity[key]]));
}

function sameIdentity(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return IDENTITY_KEYS.every(key => a[key] === b[key]);
}

/** /proc/<pid>/stat after the command name: state, ppid, pgrp, ... starttime. */
function procStat(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], pgrp: Number(fields[2]), start: fields[19] };
  } catch { return undefined; }
}

/** This exact process (pid and start time) still runs; zombies do not. */
export function alive(pid, start) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  const stat = procStat(pid);
  if (!stat) return false;
  if (stat.state === "Z" || stat.state === "X") return false;
  return start === undefined || stat.start === start;
}

/** Some live process is still in process group pgid. */
function groupAlive(pgid) {
  let entries;
  try { entries = fs.readdirSync("/proc"); } catch { return false; }
  return entries.some(name => {
    if (!/^\d+$/.test(name)) return false;
    const stat = procStat(Number(name));
    return stat !== undefined && stat.pgrp === pgid && stat.state !== "Z" && stat.state !== "X";
  });
}

/** The group a record started still exists: its leader, or members left
 * after the leader exited. A live process under the leader's pid with
 * another start time means the number was reused: the kernel hands out a
 * pid only once no group uses it, so the old group is gone. */
function groupOf(record) {
  if (!Number.isSafeInteger(record.pid) || record.pid <= 1) return false;
  const leader = procStat(record.pid);
  if (leader && leader.state !== "Z" && leader.state !== "X" && leader.start !== record.start) return false;
  return groupAlive(record.pid);
}

/** What makes two containers different, a snapshot restore included. */
function containerMarker() {
  let boot = "";
  try { boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { /* unreadable */ }
  return `${boot}/${procStat(1)?.start ?? ""}`;
}

export class State {
  constructor(dir = STATE_DIR) {
    this.dir = dir;
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
    const info = fs.lstatSync(dir);
    if (!info.isDirectory() || !ownPrivate(info)) throw fail("unsafe management state directory");
    this.file = path.join(dir, "state.json");
    this.lockFile = path.join(dir, "state.lock");
  }

  read() {
    let data;
    try {
      const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        if (!ownPrivate(fs.fstatSync(fd))) throw fail("unsafe management state");
        data = JSON.parse(fs.readFileSync(fd, "utf8"));
      } finally { fs.closeSync(fd); }
    } catch (error) { if (error.rejected) throw error; }
    const marker = containerMarker();
    // Another container (a restore from a snapshot) starts afresh.
    if (!data || data.marker !== marker) return { epoch: randomUUID(), marker, current: undefined, records: [] };
    return data;
  }

  write(data) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    // Never through a link planted at the temporary name.
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, this.file);
  }

  /** Every change goes through here, one at a time. */
  async update(change) {
    const deadline = Date.now() + 5_000;
    let fd;
    for (;;) {
      try { fd = fs.openSync(this.lockFile, "wx", 0o600); break; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        // A launcher killed while holding the lock leaves it behind.
        let stale = false;
        try { stale = Date.now() - fs.statSync(this.lockFile).mtimeMs > STALE_MS; } catch { continue; }
        if (stale) {
          // Renamed away, not removed: of two waiters only one moves it, and
          // neither can remove a lock the other has just taken.
          const moved = `${this.lockFile}.${process.pid}.${randomUUID()}.stale`;
          try { fs.renameSync(this.lockFile, moved); fs.rmSync(moved, { force: true }); } catch { /* another waiter took it */ }
          continue;
        }
        // Nothing was done: a rejection, not an unknown outcome.
        if (Date.now() > deadline) throw fail("management state is locked");
        await sleep(10);
      }
    }
    try {
      const data = this.read();
      const result = change(data);
      this.write(data);
      return result;
    } finally { fs.closeSync(fd); fs.rmSync(this.lockFile, { force: true }); }
  }

  get epoch() { return this.read().epoch; }
  record(id) { return this.read().records.find(record => record.id === id); }
  current() { const data = this.read(); return data.records.find(record => record.id === data.current); }

  /** The record a status or kill request names exactly. */
  exact(request) {
    const data = this.read();
    const record = data.records.find(entry => entry.id === request.target);
    if (!record || request.epoch !== data.epoch) throw fail("no such management process");
    const identity = checkIdentity(request.identity);
    // Recovery is never authenticated by caller-supplied fields alone.
    if (record.identity === undefined && (request.requireBound === true || identity !== undefined)) throw fail("management target has no bound identity");
    if (record.identity !== undefined && !sameIdentity(record.identity, identity)) throw fail("management identity mismatch");
    if ("holderHash" in request || "sandboxId" in request) {
      if (!record.holder || request.holderHash !== record.holder.holderHash || request.sandboxId !== record.holder.sandboxId) throw fail("management holder binding mismatch");
    }
    return record;
  }
}

function busy(record) {
  if (!record || record.status === "failed") return false;
  if (record.status === "starting") return Date.now() - record.claimedAt < STALE_MS;
  return groupOf(record);
}

function handoffFile(state, id) { return path.join(state.dir, `${id}.spec.json`); }

/** The process's stdout and stderr, private to the launcher's user. */
export function logFile(state, id) { return path.join(state.dir, `${id}.log`); }

/** Removes credential handoffs no supervisor took. */
function sweepHandoffs(state) {
  for (const name of fs.readdirSync(state.dir)) {
    if (!name.endsWith(".spec.json")) continue;
    const file = path.join(state.dir, name);
    try { if (Date.now() - fs.statSync(file).mtimeMs > STALE_MS) fs.rmSync(file, { force: true }); } catch { /* gone */ }
  }
}

/** Starts spec under a detached supervisor; resolves once the pid is known. */
export async function start(state, request, { launcher = fileURLToPath(import.meta.url), trust = trustedFile, timeoutMs = 10_000 } = {}) {
  const spec = checkSpec(request.spec);
  const identity = checkIdentity(request.identity);
  if (!trust(spec.command)) throw fail("management command must be a root-owned file no one else can write");
  sweepHandoffs(state);
  const id = randomUUID();
  const holder = holderBinding(spec.env.OPENMA_SANDBOX_TOKEN, request.sandboxId);
  const epoch = await state.update(data => {
    // Busy while the last process or anything left in its group runs.
    if (busy(data.records.find(record => record.id === data.current))) throw fail(BUSY);
    const records = [...data.records, { id, pid: 0, identity, ...(holder ? { holder } : {}), status: "starting", claimedAt: Date.now() }];
    // A process no longer answerable keeps no log.
    for (const gone of records.slice(0, -KEEP)) fs.rmSync(logFile(state, gone.id), { force: true });
    data.records = records.slice(-KEEP);
    data.current = id;
    return data.epoch;
  });
  const handoff = handoffFile(state, id);
  fs.writeFileSync(handoff, JSON.stringify(spec), { mode: 0o600, flag: "wx" });
  const supervisor = spawn(process.execPath, [launcher, "supervise", id], {
    detached: true, stdio: "ignore", env: { OMA_MANAGED_STATE_DIR: state.dir, PATH: "/usr/bin:/bin" },
  });
  supervisor.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = state.record(id);
    if (record && record.status !== "starting") {
      if (record.status === "failed") throw fail("native spawn failed");
      return { id, epoch, pid: record.pid };
    }
    await sleep(20);
  }
  // Taking the handoff back proves no supervisor will ever start it.
  try { fs.unlinkSync(handoff); }
  catch { throw new Error("management launch outcome unknown"); }
  await state.update(data => {
    const record = data.records.find(entry => entry.id === id);
    if (record?.status === "starting") record.status = "failed";
  });
  throw fail("native spawn failed");
}

/** A supervisor's write must not be lost to a busy lock, nor crash it. */
async function persist(state, change) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try { return await state.update(change); } catch { await sleep(250); }
  }
  return undefined;
}

/** Keeps a log from filling the disk: past MAX_LOG it is cut to its tail
 * half, checked while the process runs. */
function capLog(file) {
  const timer = setInterval(() => {
    try {
      const size = fs.statSync(file).size;
      if (size <= MAX_LOG) return;
      const keep = Buffer.alloc(MAX_LOG / 2);
      const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
      try {
        fs.readSync(fd, keep, 0, keep.length, size - keep.length);
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, keep, 0, keep.length, 0);
      } finally { fs.closeSync(fd); }
    } catch { /* gone */ }
  }, 10_000);
  timer.unref();
}

/** The supervisor: exec the spec with exactly its environment (and a
 * default PATH when it has none), record exit. */
export async function supervise(state, id) {
  const handoff = handoffFile(state, id);
  let spec;
  try { spec = readRequest(handoff); } catch { return; }
  const mine = data => {
    const record = data.records.find(entry => entry.id === id);
    return record && data.current === id ? record : undefined;
  };
  // The claim must still be live, and is renewed for the spawn: a start
  // treats a starting record older than STALE_MS as abandoned and takes the
  // slot, so a supervisor that stalled past it must not spawn as well.
  const claimed = await persist(state, data => {
    const record = mine(data);
    if (record?.status !== "starting") return false;
    if (Date.now() - record.claimedAt >= STALE_MS) { record.status = "failed"; return false; }
    record.claimedAt = Date.now();
    return true;
  });
  if (!claimed) return;
  let child;
  try {
    // No pipes: the process talks to its control plane directly. Its output
    // goes to a private file, which is all there is to read when it fails.
    const out = fs.openSync(logFile(state, id), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    const env = spec.env.PATH === undefined ? { ...spec.env, PATH: DEFAULT_PATH } : spec.env;
    try { child = spawn(spec.command, spec.args, { env, cwd: spec.cwd, detached: true, stdio: ["ignore", out, out] }); }
    finally { fs.closeSync(out); }
    capLog(logFile(state, id));
  } catch {
    await persist(state, data => { const record = mine(data); if (record) record.status = "failed"; });
    return;
  }
  const started = new Promise(resolve => {
    child.once("error", () => {
      void persist(state, data => { const record = mine(data); if (record?.status === "starting") record.status = "failed"; }).then(resolve);
    });
    child.once("spawn", () => {
      // Read now: the process may be gone by the time the lock is held.
      const startTime = procStat(child.pid)?.start;
      void persist(state, data => {
        const record = mine(data);
        if (record?.status !== "starting") {
          // The slot moved on while this child started: it must not run beside
          // the slot's current process.
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
          return;
        }
        Object.assign(record, { pid: child.pid, start: startTime, status: "running", startedAt: new Date().toISOString() });
      }).then(resolve);
    });
  });
  child.once("exit", (code, signal) => {
    void started.then(() => persist(state, data => {
      const record = data.records.find(entry => entry.id === id);
      if (record?.status === "running") Object.assign(record, { status: "exited", exitCode: code, signal, exitedAt: new Date().toISOString() });
    }));
  });
}

export function status(state, request) {
  const record = state.exact(request);
  return record.status === "running" && alive(record.pid, record.start) ? "running" : "exited";
}

function signalGroup(record, signal) {
  if (!groupOf(record)) return;
  try { process.kill(-record.pid, signal); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
}

/** Signals the whole process group, descendants included, also after the
 * leader exited; SIGTERM is followed by SIGKILL, as on E2B. */
export async function kill(state, request) {
  if (request.signal !== "SIGTERM" && request.signal !== "SIGKILL") throw fail("unsupported management signal");
  const record = state.exact(request);
  if (record.status === "starting") throw fail("management process not started");
  if (record.cleaned || record.status === "failed") return;
  signalGroup(record, request.signal);
  if (request.signal === "SIGTERM") {
    await sleep(100);
    signalGroup(record, "SIGKILL");
  }
  await state.update(data => {
    const entry = data.records.find(item => item.id === record.id);
    if (entry) entry.cleaned = true;
  });
}

export function inspect(state) {
  const data = state.read();
  const record = data.records.find(entry => entry.id === data.current);
  if (!record || record.status === "starting" || record.status === "failed") throw fail("no trustworthy management locator");
  if (record.identity === undefined) throw fail("management identity unavailable");
  const running = record.status === "running" && alive(record.pid, record.start);
  return { id: record.id, epoch: data.epoch, pid: record.pid, identity: record.identity, status: running ? "running" : "exited", ...(record.holder ?? {}) };
}

async function main(argv) {
  const [op, file] = argv;
  const self = fileURLToPath(import.meta.url);
  if (op === "supervise") { await supervise(new State(), file); return undefined; }
  if (!trustedFile(self)) throw fail("untrusted launcher: it must be root-owned and writable by no one else");
  if (op === "ready") return { version: VERSION };
  if (!file) throw fail("request file required");
  const request = readRequest(file);
  const state = new State();
  switch (op) {
    case "start": return start(state, request);
    case "status": return { status: status(state, request) };
    case "kill": await kill(state, request); return {};
    case "inspect": return inspect(state);
    default: throw fail("unknown management operation");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    result => { if (result !== undefined) process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n"); },
    error => {
      // Only this launcher's own messages go back: a native error could
      // carry a path or value from the request.
      const rejected = error.rejected === true;
      const message = rejected ? String(error.message) : process.argv[2] === "start" ? "native spawn failed" : "management request failed";
      process.stdout.write(JSON.stringify({ ok: false, error: message, rejected }) + "\n");
      process.exitCode = 1;
    },
  );
}
