// Duplex processes against the real sandbox server. Needs SANDBOX_SERVER=<path to spike/managed-sandbox/sandbox/server.py>.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FencedHttpSandbox, SandboxFencedError, type SandboxProvisioner } from "./fenced-http.ts";

const serverPath = process.env.SANDBOX_SERVER;
const ADMIN = "adm_duplex_test";
let server: ChildProcess | undefined;
let url = "";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

before(async () => {
  if (!serverPath) return;
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  server = spawn("python3", [serverPath], {
    env: { ...process.env, SANDBOX_ROOT: mkdtempSync(join(tmpdir(), "duplex-")), SANDBOX_PORT: String(port), SANDBOX_ADMIN_KEY: ADMIN },
    stdio: "inherit",
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("sandbox server did not start");
});

after(() => void server?.kill());

const provisioner: SandboxProvisioner = {
  outputs: "in-sandbox",
  create: async () => ({ url, adminKey: ADMIN, destroy: async () => {} }),
};

function binding(n: number) {
  return { generation: n, executionId: "exe", attemptId: `att${n}`, expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, text: string): Promise<string> {
  let got = "";
  while (!got.includes(text)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended before ${JSON.stringify(text)}; got ${JSON.stringify(got)}`);
    got += new TextDecoder().decode(value);
  }
  return got;
}

const skip = !serverPath && "SANDBOX_SERVER is not set";

test("stdin and stdout stay open together, so each reply arrives before the next write", { skip }, async () => {
  const sandbox = new FencedHttpSandbox("sess-duplex", provisioner, { cwd: "." });
  await sandbox.bindExecution(binding(1));
  const proc = await sandbox.spawnDuplexProcess({
    command: "python3",
    args: ["-u", "-c", "import sys\nfor l in sys.stdin: print(l.strip().upper(), flush=True)"],
  });
  const writer = proc.stdin.getWriter();
  const reader = proc.stdout.getReader();
  await writer.write(new TextEncoder().encode("ping\n"));
  assert.match(await readUntil(reader, "PING"), /PING/);
  await writer.write(new TextEncoder().encode("pong\n"));
  assert.match(await readUntil(reader, "PONG"), /PONG/);
  await writer.close();
  assert.deepEqual(await proc.exited, { code: 0, signal: null });
  assert.equal((await reader.read()).done, true);
});

test("spec env reaches the process, undefined removes a value, and stderr is separate", { skip }, async () => {
  const sandbox = new FencedHttpSandbox("sess-env", provisioner, { cwd: "." });
  await sandbox.bindExecution(binding(2));
  await sandbox.setEnvVars({ FROM_SANDBOX: "kept", DROP_ME: "x" });
  const proc = await sandbox.spawnDuplexProcess({
    command: "bash",
    args: ["-c", 'echo "$FROM_SANDBOX $FROM_SPEC ${DROP_ME:-gone}"; echo oops >&2'],
    env: { FROM_SPEC: "spec", DROP_ME: undefined },
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  assert.equal(out, "kept spec gone\n");
  assert.equal(err, "oops\n");
  assert.equal((await proc.exited).code, 0);
});

test("a newer binding kills the process and the old binding can no longer start one", { skip }, async () => {
  const old = new FencedHttpSandbox("sess-fence", provisioner, { cwd: "." });
  await old.bindExecution(binding(3));
  const proc = await old.spawnDuplexProcess({ command: "sleep", args: ["30"] });
  const successor = new FencedHttpSandbox("sess-fence", provisioner, { cwd: "." });
  const started = Date.now();
  await successor.bindExecution(binding(4));
  assert.deepEqual(await proc.exited, { code: null, signal: "SIGKILL" });
  assert.ok(Date.now() - started < 5_000);
  await assert.rejects(old.spawnDuplexProcess({ command: "true" }), SandboxFencedError);
});

test("kill escalates to SIGKILL when SIGTERM is ignored", { skip }, async () => {
  const sandbox = new FencedHttpSandbox("sess-kill", provisioner, { cwd: "." });
  await sandbox.bindExecution(binding(5));
  const proc = await sandbox.spawnDuplexProcess({ command: "bash", args: ["-c", "trap '' TERM; sleep 30"] });
  await new Promise((r) => setTimeout(r, 300)); // let bash install the trap
  await proc.kill("SIGTERM");
  assert.deepEqual(await proc.exited, { code: null, signal: "SIGKILL" });
});

test("aborting the execution kills the process", { skip }, async () => {
  const sandbox = new FencedHttpSandbox("sess-abort", provisioner, { cwd: "." });
  const ctl = new AbortController();
  await sandbox.bindExecution(binding(6), ctl.signal);
  const proc = await sandbox.spawnDuplexProcess({ command: "sleep", args: ["30"] });
  ctl.abort();
  assert.equal((await proc.exited).signal, "SIGKILL");
});

test("the process gets a long-lived egress token with the per-command git rewrites", { skip }, async () => {
  const sandbox = new FencedHttpSandbox("sess-egress", provisioner, {
    cwd: ".",
    egress: { proxyUrl: "http://10.0.0.5:8080", secret: "s", gitHosts: ["gitlab.example.com"], ttlSec: 60, processTtlSec: 7200 },
  });
  await sandbox.bindExecution(binding(7));
  const proc = await sandbox.spawnDuplexProcess({ command: "bash", args: ["-c", 'echo "$EGRESS_PROXY_URL $EGRESS_TOKEN"'] });
  const [proxy, token] = (await new Response(proc.stdout).text()).trim().split(" ");
  assert.equal(proxy, "http://10.0.0.5:8080");
  const exp = JSON.parse(Buffer.from(token!.slice(4).split(".")[0]!, "base64url").toString()).exp as number;
  assert.ok(exp - Date.now() / 1000 > 7000, "process token should outlive the 60 s per-command TTL");
});
