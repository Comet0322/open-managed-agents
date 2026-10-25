// AUTH_SIGNUP_ALLOWED_EMAILS: only listed addresses can create a user; the rest get 403 and no user row.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { loadNodeConfig, type NodeConfig } from "../src/config";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";
import { createBetterAuthComponent, nodeDefaults, openNodeDatabase } from "../src/components";

const BASE = "http://localhost:8080";
const created: NodeControlPlane[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const cp of created.splice(0)) await cp.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function testConfig(allowed: string | undefined): NodeConfig {
  const dir = mkdtempSync(join(tmpdir(), "oma-signup-"));
  dirs.push(dir);
  return loadNodeConfig({
    NODE_ENV: "test",
    BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
    PUBLIC_BASE_URL: BASE,
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    DATABASE_PATH: join(dir, "oma.db"),
    AUTH_DATABASE_PATH: join(dir, "auth.db"),
    SANDBOX_WORKDIR: join(dir, "sandboxes"),
    MEMORY_BLOB_DIR: join(dir, "memories"),
    FILES_BLOB_DIR: join(dir, "files"),
    SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    ANTHROPIC_API_KEY: "unused",
    ...(allowed === undefined ? {} : { AUTH_SIGNUP_ALLOWED_EMAILS: allowed }),
  });
}

async function boot(allowed: string | undefined) {
  const config = testConfig(allowed);
  const database = await openNodeDatabase(config.database);
  const auth = await createBetterAuthComponent({ config, database, email: null });
  const cp = await createNodeControlPlane(await nodeDefaults(config, { database, auth }));
  created.push(cp);
  return { cp, config };
}

const signUp = (cp: NodeControlPlane, email: string) =>
  cp.fetch(new Request(`${BASE}/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password: "correct-horse-battery-1", name: "n" }),
  }));

function userCount(config: NodeConfig): number {
  const db = new Database(config.auth.databasePath, { readonly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM "user"`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe("sign-up allowlist", () => {
  it("lets a listed address register (case-insensitively) and refuses everyone else", async () => {
    const { cp, config } = await boot("Admin@Corp.test");
    expect((await signUp(cp, "admin@corp.test")).status).toBe(200);
    const refused = await signUp(cp, "rando@corp.test");
    expect(refused.status).toBe(403);
    expect(userCount(config)).toBe(1);
  });

  it("closes sign-up entirely when the list is empty", async () => {
    const { cp, config } = await boot("");
    expect((await signUp(cp, "admin@corp.test")).status).toBe(403);
    expect(userCount(config)).toBe(0);
  });

  it("leaves sign-up open when the variable is unset", async () => {
    const { cp } = await boot(undefined);
    expect((await signUp(cp, "anyone@corp.test")).status).toBe(200);
  });
});
