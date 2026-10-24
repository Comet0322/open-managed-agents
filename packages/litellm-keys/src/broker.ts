// Short-lived, per-session LiteLLM virtual keys bound to a user.
//
// The model credential a harness holds is never the company's provider key and never a long-lived LiteLLM key:
// it is a key minted for one session, attributed to the requesting user (`user_id`, no `team_id`), limited to the
// model the Model Card names, with a budget and a short expiry. A new mint for the same session first deletes the
// keys earlier attempts of that session left behind, so an executor that lost its lease cannot keep calling models.

export interface LiteLLMKeyBrokerOptions {
  baseUrl: string;
  adminKey: string;
  /** Key lifetime in seconds. */
  ttlSec?: number;
  maxBudget?: number;
  rpmLimit?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface SessionKeyRequest {
  tenantId: string;
  sessionId: string;
  /** The person the usage is attributed to. */
  userId: string;
  /** LiteLLM model names the key may call. */
  models: string[];
}

interface Minted {
  key: string;
  alias: string;
  expiresAtMs: number;
}

export class LiteLLMKeyBroker {
  readonly #o: Required<Pick<LiteLLMKeyBrokerOptions, "baseUrl" | "adminKey" | "ttlSec">> & LiteLLMKeyBrokerOptions;
  readonly #live = new Map<string, Minted>();
  readonly #inflight = new Map<string, Promise<Minted>>();
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  constructor(o: LiteLLMKeyBrokerOptions) {
    this.#o = { ttlSec: 900, ...o };
    this.#fetch = o.fetch ?? fetch;
    this.#now = o.now ?? Date.now;
  }

  static aliasPrefix(sessionId: string): string {
    return `oma-${sessionId}-`;
  }

  async #call(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<Record<string, unknown>> {
    const res = await this.#fetch(`${this.#o.baseUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#o.adminKey}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`litellm ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  /** Delete every key whose alias starts with `prefix` and that belongs to `userId`. */
  async #revokeByPrefix(userId: string, prefix: string): Promise<number> {
    const list = await this.#call(`/key/list?user_id=${encodeURIComponent(userId)}&return_full_object=true&size=100`);
    const keys = (list.keys as Array<Record<string, unknown>> | undefined) ?? [];
    const aliases = keys.map((k) => String(k.key_alias ?? "")).filter((a) => a.startsWith(prefix));
    if (aliases.length > 0) await this.#call("/key/delete", { key_aliases: aliases });
    return aliases.length;
  }

  /** A key for this session; minted on first use and reused until shortly before it expires. */
  keyFor(req: SessionKeyRequest): Promise<string> {
    const cached = this.#live.get(req.sessionId);
    if (cached && cached.expiresAtMs - this.#now() > 30_000) return Promise.resolve(cached.key);
    let pending = this.#inflight.get(req.sessionId);
    if (!pending) {
      pending = this.#mint(req).finally(() => this.#inflight.delete(req.sessionId));
      this.#inflight.set(req.sessionId, pending);
    }
    return pending.then((m) => m.key);
  }

  async #mint(req: SessionKeyRequest): Promise<Minted> {
    if (!req.userId) throw new Error("a LiteLLM session key needs a user_id");
    await this.#revokeByPrefix(req.userId, LiteLLMKeyBroker.aliasPrefix(req.sessionId));
    const alias = `${LiteLLMKeyBroker.aliasPrefix(req.sessionId)}${this.#now().toString(36)}`;
    const out = await this.#call("/key/generate", {
      key_alias: alias,
      user_id: req.userId,
      models: req.models,
      duration: `${this.#o.ttlSec}s`,
      ...(this.#o.maxBudget !== undefined && { max_budget: this.#o.maxBudget }),
      ...(this.#o.rpmLimit !== undefined && { rpm_limit: this.#o.rpmLimit }),
      metadata: { oma_tenant: req.tenantId, oma_session: req.sessionId },
    });
    const key = String(out.key ?? "");
    if (!key) throw new Error("litellm returned no key");
    const minted = { key, alias, expiresAtMs: this.#now() + this.#o.ttlSec * 1000 };
    this.#live.set(req.sessionId, minted);
    return minted;
  }

  /** Revoke this session's key (end of an execution). */
  async release(sessionId: string, userId: string): Promise<void> {
    this.#live.delete(sessionId);
    await this.#revokeByPrefix(userId, LiteLLMKeyBroker.aliasPrefix(sessionId)).catch(() => undefined);
  }
}

export function brokerFromEnv(env: Readonly<Record<string, string | undefined>>): LiteLLMKeyBroker | null {
  if (!env.LITELLM_BASE_URL || !env.LITELLM_ADMIN_KEY) return null;
  return new LiteLLMKeyBroker({
    baseUrl: env.LITELLM_BASE_URL,
    adminKey: env.LITELLM_ADMIN_KEY,
    ...(env.LITELLM_KEY_TTL_SEC && { ttlSec: Number(env.LITELLM_KEY_TTL_SEC) }),
    ...(env.LITELLM_KEY_MAX_BUDGET && { maxBudget: Number(env.LITELLM_KEY_MAX_BUDGET) }),
    ...(env.LITELLM_KEY_RPM && { rpmLimit: Number(env.LITELLM_KEY_RPM) }),
  });
}
