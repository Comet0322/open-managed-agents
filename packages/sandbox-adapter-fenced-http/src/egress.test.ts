import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { egressEnv, mintEgressToken, resolveProxyUrl } from "./fenced-http.ts";

test("token is signed, names the session and expires", () => {
  const t = mintEgressToken("s3cret", "sess-1", 60, 1_000_000);
  const [payload, sig] = t.slice(4).split(".");
  assert.equal(sig, createHmac("sha256", "s3cret").update(payload!).digest("base64url"));
  assert.deepEqual(JSON.parse(Buffer.from(payload!, "base64url").toString()), { s: "sess-1", exp: 1060 });
});

test("git is pointed at the proxy per command, one rewrite per host", () => {
  const env = egressEnv({ proxyUrl: "http://10.0.0.5:8080/", secret: "x", gitHosts: ["gitlab.example.com", "http://127.0.0.1:8000"] }, "sess-1", 0);
  assert.equal(env.GIT_CONFIG_COUNT, "3");
  assert.equal(env.GIT_CONFIG_KEY_0, "url.http://10.0.0.5:8080/git/gitlab.example.com/.insteadOf");
  assert.equal(env.GIT_CONFIG_VALUE_0, "https://gitlab.example.com/");
  assert.equal(env.GIT_CONFIG_VALUE_1, "http://127.0.0.1:8000/");
  assert.equal(env.GIT_CONFIG_KEY_2, "http.http://10.0.0.5:8080/.extraHeader");
  assert.match(env.GIT_CONFIG_VALUE_2!, /^X-Egress-Token: egr_/);
  assert.ok(!JSON.stringify(env).includes("\"x\""), "secret must not appear");
});

test("command secrets are held back when an egress proxy supplies credentials", async () => {
  const { FencedHttpSandbox } = await import("./fenced-http.ts");
  const calls: Array<Record<string, string>> = [];
  const provisioner = { outputs: "in-sandbox" as const, create: async () => ({ url: "http://sandbox.invalid", adminKey: "k", destroy: async () => {} }) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.endsWith("/admin/fence")) return new Response("{}", { status: 200 });
    if (url.endsWith("/exec")) { calls.push(JSON.parse(init!.body!).env); return Response.json({ exit_code: 0, stdout: "", stderr: "" }); }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    for (const egress of [undefined, { proxyUrl: "http://10.0.0.5:8080", secret: "s", gitHosts: ["gitlab.example.com"] }]) {
      const sb = new FencedHttpSandbox("sess-1", provisioner, egress ? { egress } : {});
      sb.registerCommandSecrets("git", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.x.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: Basic abc" });
      await sb.bindExecution({ executionId: "e", attemptId: "a", expiresAt: new Date(Date.now() + 60_000).toISOString() } as never);
      await sb.exec("git clone x");
      await sb.exec("ls");
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls[0]!.GIT_CONFIG_VALUE_0, "Authorization: Basic abc", "without egress the secret reaches git commands");
  assert.equal(calls[1]!.GIT_CONFIG_VALUE_0, undefined, "but not other commands");
  assert.match(calls[2]!.GIT_CONFIG_VALUE_0 ?? "", /^https:\/\/gitlab\.example\.com\/$/, "with egress the proxy rewrite stays");
  assert.ok(!JSON.stringify(calls[2]).includes("Basic abc"), "and the secret is never sent");
});

test("a proxy host name is resolved to an address because sandboxes have no DNS", async () => {
  assert.equal(await resolveProxyUrl("http://10.96.0.5:8080"), "http://10.96.0.5:8080");
  assert.equal(await resolveProxyUrl("http://localhost:8080"), "http://127.0.0.1:8080");
});
