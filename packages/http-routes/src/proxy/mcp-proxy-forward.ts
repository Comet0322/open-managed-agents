import type { ForwardOutcome } from "@open-managed-agents/managed-credential-resolver";
import type { McpProxyFinalResult } from "@open-managed-agents/mcp-access-loss";
import type { ReplayableBody } from "./forward";
import { refreshLegacyCredential } from "./legacy-credential-refresh";
import type { McpProxyPorts } from "./mcp-proxy-ports";
import type { BearerMcpTarget, McpProxyTarget } from "./mcp-proxy-target";
import { sendMcpUpstream } from "./mcp-upstream";

export interface McpProxyExchange {
  workspaceId: string;
  target: McpProxyTarget;
  method: string;
  headers: Headers;
  body: ReplayableBody;
  /** Abort the upstream request when the inbound caller disconnects. */
  signal?: AbortSignal | null;
  /** Log correlation only. */
  audit: { sessionId?: string; serverName?: string; callerKind: "http" | "rpc-mcp" | "rpc-outbound" };
  /** Sees the final upstream response (access-loss classification). A
   * plain body is buffered first; an event stream (text/event-stream) is
   * passed through as it arrives and observed once it ends. Without it the
   * response streams through. */
  onFinal?: (result: McpProxyFinalResult) => Promise<void>;
}

/**
 * One proxied MCP exchange: inject the target's credential and, on a 401 from
 * a refreshable credential, refresh once and retry. Only a 401 refreshes: a
 * 403 is a permission decision, and rotating the token on it would write the
 * Vault on every forbidden request without ever recovering.
 */
export async function forwardMcpProxyTarget(
  ports: Pick<McpProxyPorts, "legacyCredentials" | "managedCredentials" | "log" | "fetch">,
  exchange: McpProxyExchange,
): Promise<Response> {
  const started = Date.now();
  const { target } = exchange;
  const send = (accessToken: string | null) => sendMcpUpstream({
    upstreamUrl: target.upstreamUrl,
    method: exchange.method,
    headers: exchange.headers,
    body: exchange.body,
    accessToken,
    signal: exchange.signal,
    ...(ports.fetch !== undefined && { fetcher: ports.fetch }),
  });
  const outcome = target.upstreamToken === null
    ? sentOnce(await send(null))
    : "managed" in target
      ? await ports.managedCredentials().forward(exchange.workspaceId, target.managed, send)
      : await forwardWithLegacyRefresh(ports, exchange.workspaceId, target, send);
  logExchange(ports.log, exchange, outcome, started);
  return finish(outcome, exchange.onFinal, ports.log);
}

function sentOnce(response: Response): ForwardOutcome {
  return { response, refreshed: false, refreshFailed: false, refreshFailureCode: null };
}

/** A refused refresh re-sends with the original token so the caller sees the
 * upstream's own rejection. */
async function forwardWithLegacyRefresh(
  ports: Pick<McpProxyPorts, "legacyCredentials" | "fetch">,
  workspaceId: string,
  target: BearerMcpTarget,
  send: (accessToken: string) => Promise<Response>,
): Promise<ForwardOutcome> {
  const first = await send(target.upstreamToken);
  if (first.status !== 401 || target.refresh === undefined) return sentOnce(first);
  await first.body?.cancel().catch(() => undefined);
  const failure: { code: string | null } = { code: null };
  const fresh = await refreshLegacyCredential(
    { credentials: ports.legacyCredentials, ...(ports.fetch !== undefined && { fetch: ports.fetch }) },
    workspaceId,
    target.refresh,
    target.upstreamToken,
    failure,
  );
  if (fresh === null) {
    return { response: await send(target.upstreamToken), refreshed: false, refreshFailed: true, refreshFailureCode: failure.code };
  }
  return { response: await send(fresh), refreshed: true, refreshFailed: false, refreshFailureCode: null };
}

function logExchange(
  log: McpProxyPorts["log"],
  exchange: McpProxyExchange,
  outcome: ForwardOutcome,
  started: number,
): void {
  let host: string | undefined;
  try {
    host = new URL(exchange.target.upstreamUrl).hostname;
  } catch {
    host = undefined;
  }
  const fields = {
    op: outcome.refreshFailed ? "mcp_proxy.refresh_failed" : "mcp_proxy.forward",
    caller: exchange.audit.callerKind,
    tenant_id: exchange.workspaceId,
    session_id: exchange.audit.sessionId,
    server: exchange.audit.serverName,
    host,
    method: exchange.method,
    status: outcome.response.status,
    refreshed: outcome.refreshed,
    ms: Date.now() - started,
  };
  if (outcome.refreshFailed) log.warn(fields, "mcp_proxy refresh failed; returning the upstream rejection");
  else log.info(fields, outcome.refreshed ? "mcp_proxy forward (after refresh)" : "mcp_proxy forward");
}

/** How much of an event stream access-loss classification sees. */
export const MCP_STREAM_OBSERVE_LIMIT = 64 * 1024;

async function finish(
  outcome: ForwardOutcome,
  onFinal: McpProxyExchange["onFinal"],
  log: McpProxyPorts["log"],
): Promise<Response> {
  if (onFinal === undefined) return outcome.response;
  const { response } = outcome;
  const result = (bodyText: string) => ({
    status: response.status,
    bodyText,
    refreshed: outcome.refreshed,
    refreshFailed: outcome.refreshFailed,
    refreshFailureCode: outcome.refreshFailureCode,
  });
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
  // An event stream (Streamable HTTP's SSE answer, a subscriptions/listen
  // stream) may stay open for the whole session: buffering it would hold
  // every event back until the upstream closed, and a client waiting for the
  // first one gives up. Pass it through; classify a capped copy when it ends.
  if (response.body !== null && isEventStream(response)) {
    const observe = (bodyText: string) => Promise.resolve().then(() => onFinal(result(bodyText))).catch((error: unknown) => {
      log.warn({ op: "mcp_proxy.stream_observe_failed", error: error instanceof Error ? error.message : String(error) },
        "mcp_proxy could not observe an event stream for access loss");
    });
    return new Response(passThrough(response.body, MCP_STREAM_OBSERVE_LIMIT, observe),
      { status: response.status, statusText: response.statusText, headers });
  }
  const bodyText = await response.text();
  await onFinal(result(bodyText));
  return new Response(bodyText, { status: response.status, statusText: response.statusText, headers });
}

function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() === "text/event-stream";
}

/** The upstream body for the caller, read only as fast as the caller reads
 * it. Its first `limit` bytes are kept, and handed to `ended` once the
 * upstream ends. A caller that goes away cancels the upstream body (closing
 * that connection), and nothing is observed: a disconnect is not an answer
 * to classify, and not worth a warning. */
function passThrough(body: ReadableStream<Uint8Array>, limit: number, ended: (text: string) => void): ReadableStream<Uint8Array> {
  const source = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let kept = 0;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try { next = await source.read(); }
      catch (error) {
        if (!cancelled) controller.error(error);
        return;
      }
      if (next.done) {
        controller.close();
        ended(text + decoder.decode());
        return;
      }
      if (kept < limit) {
        const chunk = next.value.byteLength > limit - kept ? next.value.subarray(0, limit - kept) : next.value;
        kept += chunk.byteLength;
        text += decoder.decode(chunk, { stream: true });
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      cancelled = true;
      await source.cancel(reason).catch(() => undefined);
    },
  }, { highWaterMark: 0 });
}
