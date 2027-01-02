import { isCredentialNamedKey } from "../credential-names.js";

export const HTTP_LOG_REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["x-paperclip-source-run-token"]',
  "res.headers.location",
  'req.headers["proxy-authorization"]',
  "req.headers.cookie",
  // "set-cookie" is normally a response header; keep the request-side
  // path as defensive coverage in case a proxy forwards it inbound.
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  // Credential- and session-paired headers with no debugging value.
  'req.headers["x-csrf-token"]',
  'req.headers["x-xsrf-token"]',
  'req.headers["x-api-key"]',
  // Browser and proxy URL headers can repeat OAuth, reset, and signed-link
  // query values even after the request URL itself is normalized.
  "req.headers.referer",
  "req.headers.referrer",
  'req.headers["x-forwarded-uri"]',
  'req.headers["x-original-url"]',
  'req.headers["x-rewrite-url"]',
  "res.headers.location",
  // The local board page's operator token grants board access.
  'req.headers["x-paperclip-local-operator"]',
  // Cloud proxy credentials and signed assertions authorize tenant access.
  'req.headers["x-paperclip-cloud-tenant-token"]',
  'req.headers["x-paperclip-cloud-tenant-stack-token"]',
  'req.headers["x-paperclip-cloud-session-id"]',
  'req.headers["x-paperclip-cloud-runtime-identity"]',
  'req.headers["x-paperclip-cloud-control"]',
  'req.headers["x-paperclip-cloud-inspection"]',
  // Runtime GitHub capabilities authorize credential acquisition for a live run.
  'req.headers["x-paperclip-github-capability"]',
  'req.headers["x-paperclip-runner-scope-token"]',
  'req.headers["x-paperclip-tool-gateway-token"]',
  'req.headers["x-paperclip-claim-token"]',
  // Telegram's optional webhook verification header is a reusable bearer
  // secret sent on every provider callback.
  'req.headers["x-telegram-bot-api-secret-token"]',
  // The structured failure logger adds a sanitized request-body copy under
  // `reqBody`. Keep the standard connector credential envelope covered again
  // at the final serialization boundary in case a future custom serializer
  // bypasses the recursive redactor.
  "reqBody.credentials",
  // The app-connect/reconnect body groups every provider credential under
  // `credentialValues`: a map of provider config paths
  // (`credentials.authorization`, `headers.X-Api-Key`) to the secret string for
  // each. The key names are chosen by the caller, so no fixed list of leaf
  // names can cover them. Redact the whole envelope instead.
  "reqBody.credentialValues",
  "reqBody.browserCode",
  "reqBody.redirectUrl",
  "errorContext.details.credentials",
] as const;

export const REDACTED_HEADER_VALUE = "[Redacted]";

export function isCredentialHeaderName(name: string): boolean {
  return isCredentialNamedKey(name);
}

export function redactCredentialHeaders(
  headers: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      value !== undefined && isCredentialHeaderName(name) ? REDACTED_HEADER_VALUE : value,
    ]),
  );
}

// Fork: broader header-name redaction (segment match, location/cookie), unioned
// with upstream credential-name detection.
const SENSITIVE_HTTP_HEADER_NAMES = new Set<string>([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-csrf-token",
  "x-xsrf-token",
  "referer",
  "referrer",
  "x-forwarded-uri",
  "x-original-url",
  "x-rewrite-url",
  "location",
]);
const SENSITIVE_HTTP_HEADER_SEGMENT_RE =
  /(?:^|[-_])(?:token|auth|authorization|signature|secret|key|apikey|api[-_]key|password|passwd|credentials?|jwt|bearer|session|cookie)(?:$|[-_])/i;

export function isSensitiveHttpHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return SENSITIVE_HTTP_HEADER_NAMES.has(normalized)
    || SENSITIVE_HTTP_HEADER_SEGMENT_RE.test(normalized)
    || isCredentialHeaderName(name);
}

export const REDACTED_HTTP_HEADER = "[Redacted]";

export function redactHttpHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    out[name] = isSensitiveHttpHeaderName(name) ? REDACTED_HTTP_HEADER : value;
  }
  return out;
}
