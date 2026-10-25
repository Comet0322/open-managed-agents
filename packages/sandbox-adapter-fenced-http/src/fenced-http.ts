// Sandbox adapter for the fenced exec service (spike/managed-sandbox/sandbox/server.py).
//
// The service only runs commands for the holder of the current fence token. The runner binds each execution
// attempt with `bindExecution`: that pushes a fresh token (and the attempt's lease expiry) to the sandbox, which
// invalidates the previous owner's token and kills the commands it still had running. Aborting the execution
// (an interrupt or a lost lease) kills the sandbox's running commands too, so cancel does not leave orphans.
//
// `spawnDuplexProcess` runs a long-lived process with live stdio in the sandbox (a harness such as pi-acp under
// OMA's acp-sandbox harness). It belongs to the binding that started it: a newer bind kills it like a command.
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { chmodSync, mkdirSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type {
  SandboxDuplexProcess,
  SandboxDuplexProcessPort,
  SandboxDuplexProcessSpec,
  SandboxFactory,
  SandboxPort,
} from "@open-managed-agents/sandbox";

const run = promisify(execFile);

export interface ExecutionBinding {
  generation: number;
  executionId: string;
  attemptId: string;
  /** ISO time at which the attempt's lease runs out; the sandbox refuses a bind whose lease is already over. */
  expiresAt: string;
}

export interface SandboxEndpoint {
  url: string;
  adminKey: string;
  destroy(): Promise<void>;
}

export interface SandboxVolume {
  hostPath: string;
  guestPath: string;
}

export interface SandboxProvisioner {
  /** `host-bind`: outputs are a host directory mounted into the sandbox. `in-sandbox`: they stay in the sandbox and are read back. */
  readonly outputs: "host-bind" | "in-sandbox";
  create(sessionId: string, volumes: readonly SandboxVolume[]): Promise<SandboxEndpoint>;
}

export class SandboxFencedError extends Error {
  override readonly name = "SandboxExecutionFencedError";
}

async function json(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface EgressOptions {
  /** Base URL of the egress proxy as the sandbox sees it, e.g. http://10.96.0.20:8080. */
  proxyUrl: string;
  secret: string;
  /** Git hosts the proxy serves: `gitlab.example.com` (https) or `http://host:port`. */
  gitHosts: string[];
  ttlSec?: number;
  /** Token lifetime for long-lived processes, which get one token at start (default 6 h; a newer bind kills them anyway). */
  processTtlSec?: number;
}

function b64url(b: Buffer): string {
  return b.toString("base64url");
}

/** Capability token the egress proxy verifies (spike/managed-sandbox/egress/cap.py). */
export function mintEgressToken(secret: string, sessionId: string, ttlSec: number, nowMs = Date.now()): string {
  const payload = b64url(Buffer.from(JSON.stringify({ s: sessionId, exp: Math.floor(nowMs / 1000) + ttlSec })));
  return `egr_${payload}.${b64url(createHmac("sha256", secret).update(payload).digest())}`;
}

/** Per-command environment that points git at the proxy. Nothing is written to the sandbox's files or git config. */
export function egressEnv(o: EgressOptions, sessionId: string, nowMs = Date.now(), ttlSec = o.ttlSec ?? 900): Record<string, string> {
  const proxy = o.proxyUrl.replace(/\/$/, "");
  const token = mintEgressToken(o.secret, sessionId, ttlSec, nowMs);
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0", EGRESS_PROXY_URL: proxy, EGRESS_TOKEN: token };
  let n = 0;
  for (const spec of o.gitHosts) {
    const [scheme, host] = spec.includes("://") ? (spec.split("://") as [string, string]) : ["https", spec];
    env[`GIT_CONFIG_KEY_${n}`] = `url.${proxy}/git/${host}/.insteadOf`;
    env[`GIT_CONFIG_VALUE_${n}`] = `${scheme}://${host}/`;
    n += 1;
  }
  env[`GIT_CONFIG_KEY_${n}`] = `http.${proxy}/.extraHeader`;
  env[`GIT_CONFIG_VALUE_${n}`] = `X-Egress-Token: ${token}`;
  env.GIT_CONFIG_COUNT = String(n + 1);
  return env;
}

/** Splits the sandbox's NDJSON output stream into stdout/stderr bytes and resolves with the exit. */
async function pumpOutput(
  body: ReadableStream<Uint8Array>,
  stdout: ReadableStreamDefaultController<Uint8Array>,
  stderr: ReadableStreamDefaultController<Uint8Array>,
): Promise<{ code: number | null; signal: string | null }> {
  const close = () => {
    for (const c of [stdout, stderr]) try { c.close(); } catch { /* already closed */ }
  };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        const event = JSON.parse(line) as { t: string; b64?: string; code?: number | null; signal?: string | null };
        if (event.t === "stdout" || event.t === "stderr") {
          (event.t === "stdout" ? stdout : stderr).enqueue(new Uint8Array(Buffer.from(event.b64 ?? "", "base64")));
        } else if (event.t === "exit") {
          close();
          return { code: event.code ?? null, signal: event.signal ?? null };
        }
      }
    }
  } catch { /* connection lost: the process is unreachable from here on */ }
  close();
  return { code: null, signal: "SIGKILL" };
}

export class FencedHttpSandbox implements SandboxPort, SandboxDuplexProcessPort {
  #token: string | null = null;
  #envVars: Record<string, string> = {};
  #commandSecrets: Array<{ prefix: string; secrets: Record<string, string> }> = [];
  #endpoint: SandboxEndpoint | null = null;
  #volumes: SandboxVolume[] = [];

  constructor(
    private readonly sessionId: string,
    private readonly provisioner: SandboxProvisioner,
    private readonly opts: { cwd?: string; outputsRoot?: string; egress?: EgressOptions } = {},
  ) {}

  async #ensure(): Promise<SandboxEndpoint> {
    this.#endpoint ??= await this.provisioner.create(this.sessionId, this.#volumes);
    return this.#endpoint;
  }

  sessionOutputMountCapabilities(): { durability: "durable" | "best_effort" } | null {
    if (this.provisioner.outputs === "in-sandbox") return { durability: "best_effort" };
    return this.opts.outputsRoot ? { durability: "durable" } : null;
  }

  /** Outputs are a host directory bind-mounted into the sandbox, so they must be configured before it starts. */
  async mountSessionOutputs(opts: { tenantId: string; sessionId: string }): Promise<void> {
    if (this.provisioner.outputs === "in-sandbox") return;
    if (this.#endpoint) throw new Error("mountSessionOutputs must run before the sandbox starts");
    if (!this.opts.outputsRoot) throw new Error("outputsRoot is not configured");
    const hostPath = resolve(this.opts.outputsRoot, opts.tenantId, opts.sessionId);
    mkdirSync(hostPath, { recursive: true });
    chmodSync(hostPath, 0o777); // the unprivileged command uid inside the sandbox must be able to write here
    this.#volumes.push({ hostPath, guestPath: "/mnt/session/outputs" });
  }

  /** Make this attempt the only holder of the sandbox. Throws if the attempt no longer owns its lease. */
  async bindExecution(binding: ExecutionBinding, signal?: AbortSignal): Promise<void> {
    const endpoint = await this.#ensure();
    const token = "sbx_" + randomBytes(32).toString("base64url");
    const res = await fetch(`${endpoint.url}/admin/fence`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-key": endpoint.adminKey },
      body: JSON.stringify({
        token_sha256: createHash("sha256").update(token).digest("hex"),
        lease_expires_ms: Date.parse(binding.expiresAt),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = await json(res);
      throw new SandboxFencedError(`sandbox refused execution ${binding.executionId} attempt ${binding.attemptId}: ${String(body.error ?? res.status)}`);
    }
    this.#token = token;
    const kill = () => {
      this.#token = null;
      void fetch(`${endpoint.url}/admin/kill`, { method: "POST", headers: { "x-admin-key": endpoint.adminKey } }).catch(() => undefined);
    };
    if (signal?.aborted) kill();
    else signal?.addEventListener("abort", kill, { once: true });
  }

  async #exec(cmd: string, timeoutSec: number, extraEnv?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
    const endpoint = await this.#ensure();
    if (this.#token === null) throw new SandboxFencedError("sandbox is not bound to an execution");
    const res = await fetch(`${endpoint.url}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.#token}` },
      body: JSON.stringify({ cmd, cwd: this.opts.cwd ?? ".", timeout: timeoutSec, env: { ...(this.opts.egress ? egressEnv(this.opts.egress, this.sessionId) : {}), ...this.#envVars, ...extraEnv } }),
      signal: AbortSignal.timeout((timeoutSec + 15) * 1000),
    });
    const body = await json(res);
    if (res.status === 401 || res.status === 409) throw new SandboxFencedError(`sandbox command refused: ${String(body.error ?? res.status)}`);
    if (res.status === 408) return { code: 124, stdout: "", stderr: "command timed out" };
    if (!res.ok) throw new Error(`sandbox exec failed: ${res.status} ${String(body.error ?? "")}`);
    return { code: Number(body.exit_code), stdout: String(body.stdout ?? ""), stderr: String(body.stderr ?? "") };
  }

  async exec(command: string, timeout?: number): Promise<string> {
    const secrets: Record<string, string> = {};
    // With an egress proxy the sandbox never holds a repository credential: the proxy adds it, and these
    // (OMA's per-command git Authorization headers) would also clobber the GIT_CONFIG_* that points git at the proxy.
    if (!this.opts.egress) for (const { prefix, secrets: env } of this.#commandSecrets) if (command.startsWith(prefix)) Object.assign(secrets, env);
    const r = await this.#exec(command, Math.max(1, Math.ceil((timeout ?? 120_000) / 1000)), secrets);
    const separator = r.stdout.length > 0 && !r.stdout.endsWith("\n") ? "\n" : "";
    return (r.stdout + (r.stderr ? `${separator}${r.stderr}` : "")).replace(/\s+$/, "") + (r.code !== 0 ? `\n[exit ${r.code}]` : "");
  }

  async spawnDuplexProcess(spec: SandboxDuplexProcessSpec): Promise<SandboxDuplexProcess> {
    const endpoint = await this.#ensure();
    if (this.#token === null) throw new SandboxFencedError("sandbox is not bound to an execution");
    const auth = { authorization: `Bearer ${this.#token}` };
    const env: Record<string, string> = {
      ...(this.opts.egress ? egressEnv(this.opts.egress, this.sessionId, Date.now(), this.opts.egress.processTtlSec ?? 6 * 3600) : {}),
      ...this.#envVars,
    };
    for (const [name, value] of Object.entries(spec.env ?? {})) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    const res = await fetch(`${endpoint.url}/proc`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ command: spec.command, args: spec.args ?? [], cwd: spec.cwd ?? this.opts.cwd ?? ".", env }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await json(res);
    if (res.status === 401 || res.status === 409) throw new SandboxFencedError(`sandbox refused process: ${String(body.error ?? res.status)}`);
    if (!res.ok) throw new Error(`sandbox could not start ${spec.command}: ${String(body.error ?? res.status)}`);
    const base = `${endpoint.url}/proc/${String(body.id)}`;
    const post = (path: string, init: RequestInit = {}) => fetch(`${base}/${path}`, { method: "POST", ...init, headers: { ...auth, ...init.headers } });

    // The server pings every 15 s, well inside undici's 300 s gap between body chunks.
    const output = await fetch(`${base}/output`, { headers: auth });
    if (!output.ok || !output.body) {
      await post("kill", { body: JSON.stringify({ signal: "SIGKILL" }) }).catch(() => undefined);
      throw new Error(`sandbox process output unavailable: ${output.status}`);
    }
    let stdoutCtl!: ReadableStreamDefaultController<Uint8Array>;
    let stderrCtl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (stdoutCtl = c) });
    const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (stderrCtl = c) });
    const exited = pumpOutput(output.body, stdoutCtl, stderrCtl);
    const stdin = new WritableStream<Uint8Array>({
      async write(chunk) {
        const r = await post("stdin", { body: chunk });
        if (!r.ok) throw new Error(`sandbox process stdin rejected: ${r.status}`);
      },
      async close() {
        await post("close");
      },
      async abort() {
        await post("close").catch(() => undefined);
      },
    });
    const within = (ms: number) => Promise.race([exited.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), ms))]);
    return {
      stdin, stdout, stderr, exited,
      kill: async (signal = "SIGTERM") => {
        await post("kill", { body: JSON.stringify({ signal }) }).catch(() => undefined);
        if (await within(2_000) || signal === "SIGKILL") return;
        await post("kill", { body: JSON.stringify({ signal: "SIGKILL" }) }).catch(() => undefined);
        await within(2_000);
      },
    };
  }

  /** Secrets for commands starting with `commandPrefix`; ignored (never sent to the sandbox) when an egress proxy supplies credentials. */
  registerCommandSecrets(commandPrefix: string, secrets: Record<string, string>): void {
    this.#commandSecrets.push({ prefix: commandPrefix, secrets });
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    this.#envVars = { ...this.#envVars, ...envVars };
  }

  async readFile(path: string): Promise<string> {
    const r = await this.#exec('cat -- "$P"', 60, { P: path });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `read failed: ${path}`);
    return r.stdout;
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    const r = await this.#exec('base64 -w0 -- "$P"', 60, { P: path });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `read failed: ${path}`);
    return Uint8Array.from(Buffer.from(r.stdout, "base64"));
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, new TextEncoder().encode(content));
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const b64 = Buffer.from(bytes).toString("base64");
    const r = await this.#exec('mkdir -p -- "$(dirname -- "$P")" && printf %s "$B" | base64 -d > "$P"', 60, { P: path, B: b64 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `write failed: ${path}`);
    return path;
  }

  async destroy(): Promise<void> {
    this.#token = null;
    await this.#endpoint?.destroy();
    this.#endpoint = null;
  }
}

/**
 * One hardened container per session on the local Docker daemon. The admin key is derived from a shared secret and
 * the session id, so every control-plane replica reaches (and fences) the same container instead of starting its own.
 */
export class DockerProvisioner implements SandboxProvisioner {
  readonly outputs = "host-bind" as const;

  constructor(
    private readonly adminSecret: string,
    private readonly image = "managed-sandbox:auth",
  ) {
    if (!adminSecret) throw new Error("FENCED_SANDBOX_ADMIN_SECRET (or PLATFORM_ROOT_SECRET) is required");
  }

  async create(sessionId: string, volumes: readonly SandboxVolume[]): Promise<SandboxEndpoint> {
    const name = `fsb-${sessionId}`.replace(/[^a-zA-Z0-9_.-]/g, "-");
    const adminKey = "adm_" + createHmac("sha256", this.adminSecret).update(`sandbox-admin:${sessionId}`).digest("base64url");
    const destroy = async () => void (await run("docker", ["rm", "-f", name]).catch(() => undefined));
    const running = await run("docker", ["inspect", "-f", "{{.State.Running}}", name]).then((r) => r.stdout.trim() === "true", () => false);
    if (!running) {
      await run("docker", ["rm", "-f", name]).catch(() => undefined);
      await run("docker", [
        "run", "-d", "--name", name, "--label", "fenced-http-sandbox=1",
        "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL",
        "--security-opt", "no-new-privileges:true", "--memory", "1g", "--cpus", "1", "--pids-limit", "256",
        ...volumes.flatMap((v) => ["-v", `${v.hostPath}:${v.guestPath}`]),
        "-e", `SANDBOX_ADMIN_KEY=${adminKey}`, "-e", "SANDBOX_ROOT=/workspace", "-p", "127.0.0.1::7070", this.image,
      ]);
    }
    const { stdout } = await run("docker", ["port", name, "7070/tcp"]);
    const url = `http://127.0.0.1:${stdout.trim().split("\n")[0]!.split(":").pop()}`;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${url}/health`)).ok) return { url, adminKey, destroy };
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    await destroy();
    throw new Error(`sandbox ${name} did not become healthy`);
  }
}

async function waitHealthy(url: string, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) })).ok) return;
    } catch { /* not reachable yet (for example kube-proxy has not programmed the NodePort) */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${what} did not become reachable at ${url}`);
}

function k8sName(sessionId: string): string {
  const slug = sessionId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `fsb-${slug}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 8)}`;
}

export interface K8sOptions {
  adminSecret: string;
  image: string;
  namespace: string;
  imagePullPolicy: string;
  /** `nodeport`: reach the pod through a NodePort Service on a node address (control plane outside the cluster). `podip`: in-cluster control plane. */
  access: "nodeport" | "podip";
  /** Pods labelled `app=egress-proxy` in the namespace the sandbox may reach on this port; with none, the sandbox has no network. */
  egressProxyPort?: number;
}

/**
 * One pod per session in a Kubernetes namespace. The pod runs the same fenced exec service; the admin key lives in a
 * Secret (derived from the shared secret and the session id), the namespace has a deny-all egress NetworkPolicy for
 * sandbox pods, and the pod gets no service account token.
 */
export class K8sProvisioner implements SandboxProvisioner {
  readonly outputs = "in-sandbox" as const;
  #policyApplied = false;

  constructor(private readonly o: K8sOptions) {
    if (!o.adminSecret) throw new Error("FENCED_SANDBOX_ADMIN_SECRET (or PLATFORM_ROOT_SECRET) is required");
  }

  #kubectl(args: string[], input?: string): Promise<string> {
    return new Promise((resolveP, reject) => {
      const child = execFile("kubectl", ["-n", this.o.namespace, ...args], { maxBuffer: 8 << 20 }, (err, stdout, stderr) =>
        err ? reject(new Error(`kubectl ${args[0]} failed: ${stderr || err.message}`)) : resolveP(stdout));
      if (input !== undefined) child.stdin?.end(input);
    });
  }

  async #ensureNamespacePolicy(): Promise<void> {
    if (this.#policyApplied) return;
    await this.#kubectl(["apply", "-f", "-"], JSON.stringify({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "fenced-sandbox-deny-egress", namespace: this.o.namespace },
      spec: { podSelector: { matchLabels: { app: "fenced-sandbox" } }, policyTypes: ["Egress"], egress: [] },
    }));
    if (this.o.egressProxyPort !== undefined) {
      await this.#kubectl(["apply", "-f", "-"], JSON.stringify({
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: "fenced-sandbox-allow-egress-proxy", namespace: this.o.namespace },
        spec: {
          podSelector: { matchLabels: { app: "fenced-sandbox" } },
          policyTypes: ["Egress"],
          egress: [{ to: [{ podSelector: { matchLabels: { app: "egress-proxy" } } }], ports: [{ protocol: "TCP", port: this.o.egressProxyPort }] }],
        },
      }));
    }
    this.#policyApplied = true;
  }

  async create(sessionId: string): Promise<SandboxEndpoint> {
    const name = k8sName(sessionId);
    const adminKey = "adm_" + createHmac("sha256", this.o.adminSecret).update(`sandbox-admin:${sessionId}`).digest("base64url");
    const destroy = async () => {
      await this.#kubectl(["delete", "pod,service,secret", name, "--ignore-not-found", "--wait=false"]).catch(() => undefined);
    };
    await this.#ensureNamespacePolicy();
    // A pod that is being deleted (earlier destroy) must finish going away before the name can be reused.
    const terminating = await this.#kubectl(["get", "pod", name, "-o", "jsonpath={.metadata.deletionTimestamp}"]).then((t) => t.trim() !== "", () => false);
    if (terminating) await this.#kubectl(["wait", "--for=delete", `pod/${name}`, "--timeout=60s"]).catch(() => undefined);
    const exists = await this.#kubectl(["get", "pod", name, "-o", "jsonpath={.status.phase}"]).then((p) => p === "Running" || p === "Pending", () => false);
    if (!exists) {
      const labels = { app: "fenced-sandbox", "fenced-sandbox/session": name };
      await this.#kubectl(["apply", "-f", "-"], JSON.stringify({
        apiVersion: "v1",
        kind: "List",
        items: [
          { apiVersion: "v1", kind: "Secret", metadata: { name, labels }, stringData: { adminKey } },
          {
            apiVersion: "v1", kind: "Pod", metadata: { name, labels },
            spec: {
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              restartPolicy: "Never",
              securityContext: { seccompProfile: { type: "RuntimeDefault" } },
              containers: [{
                name: "sandbox",
                image: this.o.image,
                imagePullPolicy: this.o.imagePullPolicy,
                ports: [{ containerPort: 7070 }],
                env: [
                  { name: "SANDBOX_ADMIN_KEY", valueFrom: { secretKeyRef: { name, key: "adminKey" } } },
                  { name: "SANDBOX_ROOT", value: "/workspace" },
                ],
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"], add: ["SETUID", "SETGID", "KILL"] } },
                resources: { limits: { cpu: "1", memory: "1Gi", "ephemeral-storage": "2Gi" }, requests: { cpu: "100m", memory: "128Mi" } },
                volumeMounts: [
                  { name: "workspace", mountPath: "/workspace" },
                  { name: "outputs", mountPath: "/mnt/session/outputs" },
                ],
                readinessProbe: { httpGet: { path: "/health", port: 7070 }, periodSeconds: 1 },
              }],
              volumes: [{ name: "workspace", emptyDir: {} }, { name: "outputs", emptyDir: {} }],
            },
          },
          {
            apiVersion: "v1", kind: "Service", metadata: { name, labels },
            spec: { type: this.o.access === "nodeport" ? "NodePort" : "ClusterIP", selector: { "fenced-sandbox/session": name }, ports: [{ port: 7070, targetPort: 7070 }] },
          },
        ],
      }));
    }
    await this.#kubectl(["wait", "--for=condition=Ready", `pod/${name}`, "--timeout=120s"]);
    let url: string;
    if (this.o.access === "podip") {
      url = `http://${(await this.#kubectl(["get", "pod", name, "-o", "jsonpath={.status.podIP}"])).trim()}:7070`;
    } else {
      const port = (await this.#kubectl(["get", "service", name, "-o", "jsonpath={.spec.ports[0].nodePort}"])).trim();
      const node = (await this.#kubectl(["get", "pod", name, "-o", "jsonpath={.status.hostIP}"])).trim();
      url = `http://${node}:${port}`;
    }
    await waitHealthy(url, `sandbox ${name}`);
    return { url, adminKey, destroy };
  }
}

/**
 * Sandbox pods have no DNS (deny-all egress), so the proxy URL they get must carry an address. The control plane
 * resolves a Service name once, here; a ClusterIP lives as long as its Service.
 */
export async function resolveProxyUrl(raw: string): Promise<string> {
  const u = new URL(raw);
  if (isIP(u.hostname) || isIP(u.hostname.replace(/^\[|\]$/g, ""))) return raw;
  u.hostname = (await lookup(u.hostname, { family: 4 })).address;
  return u.toString().replace(/\/$/, "");
}

export const sandboxFactory: SandboxFactory = async (ctx, env) => {
  const adminSecret = env.FENCED_SANDBOX_ADMIN_SECRET ?? env.PLATFORM_ROOT_SECRET ?? "";
  const image = env.FENCED_SANDBOX_IMAGE ?? "managed-sandbox:auth";
  const egress: EgressOptions | undefined = env.EGRESS_PROXY_URL && env.EGRESS_SECRET
    ? {
        proxyUrl: await resolveProxyUrl(env.EGRESS_PROXY_URL),
        secret: env.EGRESS_SECRET,
        gitHosts: (env.EGRESS_GIT_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
        ...(env.EGRESS_CAP_TTL_SEC && { ttlSec: Number(env.EGRESS_CAP_TTL_SEC) }),
        ...(env.EGRESS_PROCESS_CAP_TTL_SEC && { processTtlSec: Number(env.EGRESS_PROCESS_CAP_TTL_SEC) }),
      }
    : undefined;
  const provisioner = (env.FENCED_SANDBOX_PROVISIONER ?? "docker") === "k8s"
    ? new K8sProvisioner({
        adminSecret, image,
        namespace: env.FENCED_K8S_NAMESPACE ?? "msb",
        imagePullPolicy: env.FENCED_K8S_IMAGE_PULL_POLICY ?? "IfNotPresent",
        access: env.FENCED_K8S_ACCESS === "podip" ? "podip" : "nodeport",
        ...(egress && { egressProxyPort: Number(new URL(egress.proxyUrl).port || 80) }),
      })
    : new DockerProvisioner(adminSecret, image);
  return new FencedHttpSandbox(ctx.sessionId, provisioner, { outputsRoot: ctx.outputsRoot, egress });
};
