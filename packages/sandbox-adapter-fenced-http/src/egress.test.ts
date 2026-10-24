import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { egressEnv, mintEgressToken } from "./fenced-http.ts";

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
