// Session metadata forwarded upstream as headers, chosen by the operator on
// the model card. A custom header whose whole value is
// `{{session.metadata.<key>}}` is not sent as written: the hosted inference
// proxy sends the calling Session's metadata value for <key> instead, or no
// header when the Session has none. An upstream gateway can then tell whose
// request it is (say, a task id) without the sandbox holding a credential.
//
// Only `x-oma-*` headers may carry metadata: the proxy drops every `x-oma-*`
// header a caller sends, so a sandbox can neither forge nor keep one when its
// Session has no value. Session metadata is set by whoever creates or updates
// the Session through the API; the sandbox and Work tokens cannot.
//
// These headers attribute a request to a Session; they do not authenticate
// it. A gateway may rely on them only for requests whose transport identity
// is OMA's (mTLS, a mesh identity, a network path only OMA has): anyone who
// can reach the gateway directly can send any `x-oma-*` value.

const TEMPLATE = /^\{\{\s*session\.metadata\.([A-Za-z0-9_.-]{1,128})\s*\}\}$/u;
const METADATA_HEADER = /^x-oma-[a-z0-9][a-z0-9-]{0,62}$/u;
const MAX_VALUE = 1024;

export class ModelCardHeadersError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCardHeadersError";
  }
}

export interface SplitModelCardHeaders {
  /** Sent as written, by every caller of the card. */
  literal: Record<string, string> | null;
  /** Lower-case header name → Session metadata key; the inference proxy only. */
  fromSessionMetadata: Record<string, string> | null;
}

/** Separates a card's stored custom headers. A template on a header that may
 * not carry one is dropped, never sent as written. */
export function splitModelCardHeaders(headers: Record<string, string> | null | undefined): SplitModelCardHeaders {
  if (!headers) return { literal: null, fromSessionMetadata: null };
  const literal: Record<string, string> = {};
  const fromSessionMetadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = typeof value === "string" ? TEMPLATE.exec(value)?.[1] : undefined;
    // Anything but an exact template is a literal, as before templates
    // existed (new cards cannot store a malformed one).
    if (key === undefined) {
      literal[name] = value;
      continue;
    }
    if (METADATA_HEADER.test(name.toLowerCase())) fromSessionMetadata[name.toLowerCase()] = key;
  }
  return {
    literal: Object.keys(literal).length > 0 ? literal : null,
    fromSessionMetadata: Object.keys(fromSessionMetadata).length > 0 ? fromSessionMetadata : null,
  };
}

/** Refuses custom headers that would not be sent as the operator meant. */
export function validateModelCardHeaders(headers: Record<string, string> | null | undefined): void {
  if (headers === null || headers === undefined) return;
  if (typeof headers !== "object" || Array.isArray(headers)) throw new ModelCardHeadersError("custom_headers must be an object");
  // Header names are case-insensitive: two spellings of one name would leave
  // which value is sent to the order of a merge (a literal X-Oma-Task and a
  // template x-oma-task: the literal goes out when the Session has no value).
  const seen = new Map<string, string>();
  for (const name of Object.keys(headers)) {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined) throw new ModelCardHeadersError(`custom_headers.${name} and custom_headers.${other} are the same header`);
    seen.set(name.toLowerCase(), name);
  }
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") throw new ModelCardHeadersError(`custom_headers.${name} must be a string`);
    if (!value.includes("{{")) continue;
    if (!TEMPLATE.test(value)) {
      throw new ModelCardHeadersError(`custom_headers.${name}: the only template is a whole value of {{session.metadata.<key>}}`);
    }
    if (!METADATA_HEADER.test(name.toLowerCase())) {
      throw new ModelCardHeadersError(`custom_headers.${name}: Session metadata may only be sent in an x-oma-* header`);
    }
  }
}

/** The stored form again, for API responses: literal headers and templates. */
export function joinModelCardHeaders(
  literal: Record<string, string> | null | undefined,
  fromSessionMetadata: Record<string, string> | null | undefined,
): Record<string, string> | null {
  if (!literal && !fromSessionMetadata) return null;
  const joined: Record<string, string> = { ...(literal ?? {}) };
  for (const [name, key] of Object.entries(fromSessionMetadata ?? {})) joined[name] = `{{session.metadata.${key}}}`;
  return joined;
}

/** The headers a Session's metadata fills in. A missing, non-string or
 * unsendable value leaves its header out. */
export function sessionMetadataHeaderValues(
  fromSessionMetadata: Record<string, string> | null | undefined,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, key] of Object.entries(fromSessionMetadata ?? {})) {
    if (!METADATA_HEADER.test(name)) continue;
    const value = metadata?.[key];
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE) continue;
    // A header value must be visible ASCII or spaces: no line breaks.
    if (!/^[\x20-\x7e]+$/u.test(value)) continue;
    out[name] = value;
  }
  return out;
}
