import { looksLikeCredentialToken } from "@paperclipai/shared";
import { stripSecretBearingUrlParts } from "../credential-names.js";

export { stripSecretBearingUrlParts };

// Redaction for HTTP log payloads.
//
// The response-time context in http-logger.ts can copy `req.body` / `req.params` into
// 4xx/5xx log lines so operators can diagnose. Query objects are omitted and
// credential-bearing routes omit the complete body; this walker is the second
// layer for ordinary routes. Without it,
// Better Auth's `POST /api/auth/sign-in/email` body (which has the user's
// plaintext password) and similar payloads (sign-up, reset-password, API
// keys via Authorization header equivalents) end up on disk.
//
// This walker returns a shallow copy of the input with values for sensitive
// keys replaced with the literal string "[REDACTED]". Recurses into nested
// objects/arrays. Caps depth so a hostile or accidental cycle can't pin
// the logger.

import { isSensitiveHttpHeaderName } from "./http-log-redaction.js";

const SENSITIVE_KEYS = new Set<string>([
  // Provider setup payloads deliberately group all durable authentication
  // material under `credentials`. Redact the whole subtree instead of trying
  // to keep an ever-changing allowlist of provider-specific field names in
  // sync with every connector.
  "sealed",
  "handoff",
  "claim",
  "claimid",
  "claim_id",
  "managertoken",
  "manager_token",
  "configurationtoken",
  "configuration_token",
  "credential",
  "credentials",
  // The app-connect/reconnect envelope. Its keys are caller-chosen provider
  // config paths (`credentials.authorization`, `headers.X-Api-Key`), so they
  // never match a leaf name in this set; redact the envelope by name. This is
  // the durable half: the path list in http-log-redaction.ts only ever covers
  // shapes someone has already seen leak.
  "credentialvalues",
  "password",
  "currentpassword",
  "newpassword",
  "passwordconfirmation",
  "password_confirmation",
  "passwordconfirm",
  "password_confirm",
  "confirmpassword",
  "confirm_password",
  // Secret creation/update bodies use a generic `value` field. Failure logs
  // must prefer losing that diagnostic value over persisting credential
  // material. `token` is likewise ambiguous but frequently credential-bearing.
  "value",
  "token",
  "secret",
  "client_secret",
  "clientsecret",
  "oauthclientsecret",
  "oauth_client_secret",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "id_token",
  "idtoken",
  "api_key",
  "apikey",
  // Probe keys are transient, including rejected or future provider names.
  // Redact the whole container instead of maintaining a second key allowlist.
  "testcredentials",
  "authorization",
  "auth_token",
  "authtoken",
  "session_token",
  "sessiontoken",
  "private_key",
  "privatekey",
  "code",
  // Defense in depth for legacy, malformed, or provider-specific payloads
  // that place a credential outside the standard `credentials` envelope.
  "app_secret",
  "appsecret",
  "application_secret",
  "applicationsecret",
  "bot_token",
  "bottoken",
  "secret_token",
  "secrettoken",
  "signing_secret",
  "signingsecret",
  "webhook_secret",
  "webhooksecret",
  "webhookkey",
  "webhookurl",
  "paperclip_capability",
  // The Claude setup-token and hosted Google redirect login fields.
  // `browserCode` carries a one-time sign-in code or loopback redirect URL,
  // `redirectUrl` carries an OAuth callback URL, and `authorization_code`
  // carries the OAuth code; none may reach a log line.
  "browsercode",
  "browser_code",
  "redirecturl",
  "redirect_url",
  "authorization_code",
  "code_verifier",
  "codeverifier",
  "authorizationcode",
    "verification_code",
    "verificationcode",
    "security_code",
    "securitycode",
    "otp",
    "one_time_password",
    "onetimepassword",
    "passcode",
    // camelCase `passCode` normalizes to `pass_code`, so both spellings are listed.
    "pass_code",
    "pin",
    "state",
  // The workspace login handoff ticket (PAP-17572). It is a signed bearer
  // credential carried as a query parameter, so it must never reach a log line
  // even though the exchange itself answers 302.
  "ticket",
  // Not secrets Paperclip holds, but attacker-authored prose: an OAuth provider
  // controls `error_description` / `error_uri` on the callback query string, and
  // `customProps` copies the whole query into 4xx log lines. Paperclip maps the
  // `error` code to its own copy instead of reflecting these, so they have no
  // debugging value here either (PAP-17108).
  "error_description",
  "errordescription",
  "error_uri",
  "erroruri",
]);
const SENSITIVE_KEY_SEGMENT_RE =
  /(?:^|[_-])(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|passwd|password|credential|jwt|private[-_]?key|cookie|connection[-_]?string)(?:$|[_-])/i;
const NON_SENSITIVE_METRIC_KEYS = new Set(["token_count", "token_limit"]);

const MAX_DEPTH = 6;
const REDACTED = "[REDACTED]";
const URLISH_KEYS = new Set<string>([
  "href",
  "locator",
  "source",
  "source_locator",
  "sourcelocator",
  "source_url",
  "sourceurl",
  "uri",
  "url",
  // The Claude setup-token login URL. A structured `loginUrl` that reaches a log
  // sink keeps its origin and path only; the OAuth query, fragment, and any
  // credentials are stripped (SR-5 backstop).
  "loginurl",
  "login_url",
]);

function normalizePayloadKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

// Separator-free, lowercase form: `pass-code`, `pass_code`, `passCode` and
// `PASS CODE` all become `passcode`, and `verification-code` becomes
// `verificationcode`.
function compactPayloadKey(key: string): string {
  return key.toLowerCase().replace(/[-_\s.]/g, "");
}

const SENSITIVE_COMPACT_KEYS = new Set<string>(
  [...SENSITIVE_KEYS].map((entry) => entry.replace(/_/g, "")),
);

// Compound keys (userPassCode, one_time_passcode, smsVerificationCode) are
// redacted when their compact form contains one of these unambiguous
// credential tokens. Short or ambiguous tokens (code, pin, state, secret,
// token) stay exact-match or segment-match only, so keys like barcode,
// spinner, secretary or tokenCount are not over-redacted.
const SENSITIVE_COMPACT_SUBSTRINGS = [
  "password",
  "passwd",
  "passcode",
  "passphrase",
  "onetimepass",
  "onetimecode",
  "verificationcode",
  "securitycode",
  "authorizationcode",
  "browsercode",
  "privatekey",
  "apikey",
  "clientsecret",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "authtoken",
];

// `idtoken` is too short to match inside the compact form: validToken and
// paidTokens compact to validtoken and paidtokens, which contain "idtoken".
// It is matched on the normalized form instead, where `id` must start a word:
// id_token, idToken, id-token, IDToken and userIdToken match, validToken and
// paidTokens do not.
const SENSITIVE_BOUNDED_TOKEN_RE = /(?:^|[_\-\s.])id[_\-\s.]?token/;

// Whole-word credential tokens, matched on the normalized form so each must sit
// between word boundaries (start, end, `_`, `-`, space, `.` or a camelCase
// hump). `sid` and `totp` are short, so substring matching would hit side,
// insider, considerations or totpal; segment matching does not. By the same
// contract any key whose own segment is one of these words is redacted, so
// bearerToken and bearerTrend are both redacted while bearerish is not.
// `otp` is listed here too so compound one-time-code keys (otpCode, otp_code,
// smsOtp, emailOTP, user-otp) are redacted, not only the exact `otp` key.
// The mfa / two-factor / OAuth code words also match their plurals (mfaCodes,
// twoFactorCodes, oauthCodes), as the compact substrings above already do.
const SENSITIVE_WORD_TOKEN_RE =
  /(?:^|[_\-\s.])(?:bearer|otp|mfa[_\-\s.]?codes?|totp|two[_\-\s.]?factor[_\-\s.]?codes?|o[_\-\s.]?auth[_\-\s.]?codes?|credentials?|session[_\-\s.]?id|sid)(?:$|[_\-\s.])/;

function isSensitiveKey(key: string): boolean {
  const normalized = normalizePayloadKey(key);
  if (NON_SENSITIVE_METRIC_KEYS.has(normalized)) return false;
  const compact = compactPayloadKey(key);
  if (SENSITIVE_KEYS.has(normalized)
    || SENSITIVE_COMPACT_KEYS.has(compact)
    || SENSITIVE_KEY_SEGMENT_RE.test(normalized)
    || SENSITIVE_BOUNDED_TOKEN_RE.test(normalized)
    || SENSITIVE_WORD_TOKEN_RE.test(normalized)
    || SENSITIVE_COMPACT_SUBSTRINGS.some((token) => compact.includes(token))) return true;
  const lowered = key.toLowerCase();
  if (SENSITIVE_KEYS.has(lowered)) return true;
  if (!lowered.includes(".")) return false;
  const segments = lowered.split(".");
  if (segments[0] === "headers" && segments.length > 1) return true;
  return segments.some((segment) => SENSITIVE_KEYS.has(segment));
}

function isUrlishKey(key: string): boolean {
  const normalized = normalizePayloadKey(key);
  return URLISH_KEYS.has(normalized) || /(?:^|_)(?:url|uri)$/.test(normalized);
}

function isCredentialShapedKey(key: string): boolean {
  if (looksLikeCredentialToken(key)) return true;
  if (key.startsWith("access.") && looksLikeCredentialToken(key.slice("access.".length))) return true;
  return false;
}

function createRedactedKeyAllocator(existingKeys: ReadonlySet<string>): () => string {
  let usedBase = false;
  let nextSuffix = 2;
  return () => {
    if (!usedBase) {
      usedBase = true;
      if (!existingKeys.has(REDACTED)) return REDACTED;
    }
    while (existingKeys.has(`${REDACTED}_${nextSuffix}`)) {
      nextSuffix += 1;
    }
    const allocated = `${REDACTED}_${nextSuffix}`;
    nextSuffix += 1;
    return allocated;
  };
}

// Header records shaped as { name, value } (for example tool
// transportConfig.headerPolicy.staticHeaders) keep the credential in `value`,
// which the per-key check above never flags. Mirrors the static header
// sensitivity rules in packages/shared validators/tool-access.ts.
const SENSITIVE_HEADER_NAMES = new Set<string>([
  "authorization",
  "cookie",
  "proxy-authorization",
  "set-cookie",
  "x-api-key",
  "x-csrf-token",
  "x-xsrf-token",
  "x-paperclip-tool-gateway-token",
]);
const SENSITIVE_HEADER_NAME_RE =
  /(^|[-_])(access[-_]?key([-_]?id)?|api[-_]?key|auth|authorization|bearer|client[-_]?secret|cookie|credential(s)?|jwt|password|passwd|private[-_]?key|refresh[-_]?token|secret([-_]?access[-_]?key|[-_]?key)?|session([-_]?token)?|token)([-_]|$)/i;

function isSensitiveHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return SENSITIVE_HEADER_NAMES.has(normalized)
    || SENSITIVE_HEADER_NAME_RE.test(normalized)
    || isSensitiveHttpHeaderName(normalized);
}

function isSensitiveHeaderRecord(record: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(record, "value")) return false;
  const name = record.name ?? record.header;
  return typeof name === "string" && isSensitiveHeaderName(name);
}

// Inside a known header list the record's name decides, so an ordinary header
// (Accept) stays legible. Everywhere else a bare `value` is redacted by key.
const HEADER_RECORD_LIST_KEYS = new Set<string>(["static_headers"]);

export function redactSensitive(value: unknown, depth = 0, inHeaderList = false): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    if (depth + 1 > MAX_DEPTH) return undefined;
    return value.map((entry) => redactSensitive(entry, depth + 1, inHeaderList));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  let allocateRedactedKey: (() => string) | null = null;
  const out: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  const nonEmptyPlainBinding = record.type === "plain"
    && Object.prototype.hasOwnProperty.call(record, "value")
    && record.value !== "";
  const sensitiveHeaderRecord = isSensitiveHeaderRecord(record);
  const plainHeaderRecord = inHeaderList
    && !sensitiveHeaderRecord
    && typeof (record.name ?? record.header) === "string";
  for (const [key, entry] of entries) {
    if ((nonEmptyPlainBinding || sensitiveHeaderRecord) && key === "value") {
      out[key] = REDACTED;
      continue;
    }
    if (plainHeaderRecord && key === "value" && typeof entry === "string") {
      out[key] = entry;
      continue;
    }
    if (isCredentialShapedKey(key)) {
      if (!allocateRedactedKey) {
        allocateRedactedKey = createRedactedKeyAllocator(new Set(entries.map(([k]) => k)));
      }
      out[allocateRedactedKey()] = REDACTED;
      continue;
    }
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
      continue;
    }
    if (typeof entry === "string" && isUrlishKey(key)) {
      out[key] = stripSecretBearingUrlParts(entry);
      continue;
    }
    out[key] = redactSensitive(
      entry,
      depth + 1,
      Array.isArray(entry) && HEADER_RECORD_LIST_KEYS.has(normalizePayloadKey(key)),
    );
  }
  return out;
}

function collectSensitiveStringValuesInto(
  value: unknown,
  values: Set<string>,
  collectAll: boolean,
  depth: number,
): void {
  if (depth > MAX_DEPTH || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (collectAll && value.length > 0) values.add(value);
    return;
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectSensitiveStringValuesInto(entry, values, collectAll, depth + 1);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const credentialKey = isCredentialShapedKey(key);
    if (credentialKey) values.add(key);
    collectSensitiveStringValuesInto(
      entry,
      values,
      collectAll || isSensitiveKey(key) || credentialKey,
      depth + 1,
    );
  }
}

/** Collects submitted credential strings without exposing them to callers' logs. */
export function collectSensitiveStringValues(value: unknown): string[] {
  const values = new Set<string>();
  collectSensitiveStringValuesInto(value, values, false, 0);
  return [...values];
}

function encodedSensitiveVariants(values: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const value of values) {
    const normalizedValues = new Set([value, value.trim()]);
    for (const normalizedValue of normalizedValues) {
      if (normalizedValue.length === 0) continue;
      variants.add(normalizedValue);
      const json = JSON.stringify(normalizedValue);
      if (json.length >= 2) variants.add(json.slice(1, -1));
      try {
        const urlEncoded = encodeURIComponent(normalizedValue);
        variants.add(urlEncoded);
        variants.add(urlEncoded.replaceAll("%20", "+"));
      } catch {
        // A lone UTF-16 surrogate is not URI-encodable. The raw and JSON-escaped
        // forms are still covered, and error handling must never throw again
        // while trying to sanitize malformed input.
      }
    }
  }
  return [...variants]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
}

/** Decode candidate spans rather than enumerating secret encodings. This also
 * finds credentials embedded inside an encoded diagnostic or authorization value.
 * Bound nesting so untrusted provider text cannot cause unbounded decoding work. */
function redactEncodedSensitiveOccurrences(text: string, variants: readonly string[], depth = 0): string {
  if (depth >= 3 || variants.length === 0) return text;
  const containsSecret = (decoded: string) => variants.some(value => decoded.includes(value))
    || redactEncodedSensitiveOccurrences(decoded, variants, depth + 1) !== decoded;
  const percentRedacted = text.replace(/[^\s<>"`]+/g, token => {
    if (!/%[0-9a-f]{2}/i.test(token)) return token;
    // Try URI and form encoding separately: '+' is literal in URI components.
    for (const candidate of [token, token.replaceAll("+", " ")]) {
      const decoded = candidate.replace(/(?:%[0-9a-f]{2})+/gi, span => {
        try { return decodeURIComponent(span); }
        catch { return span; } // Keep malformed UTF-8 without hiding valid spans.
      });
      if (containsSecret(decoded)) return REDACTED;
    }
    return token;
  });
  return percentRedacted.replace(/[A-Za-z0-9+/_-]+={0,2}/g, token => {
    if (token.length < 4) return token;
    const canonical = token.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
    const bytes = Buffer.from(canonical, "base64");
    // Buffer accepts invalid base64; only inspect a lossless canonical decode.
    if (bytes.toString("base64").replace(/=+$/, "") !== canonical) return token;
    return containsSecret(bytes.toString("utf8")) ? REDACTED : token;
  });
}

/**
 * Redacts sensitive-shaped fields, then removes submitted credential values
 * wherever an upstream validator/provider echoed them into otherwise-safe
 * response prose.
 */
export function redactSensitiveValueOccurrences(
  value: unknown,
  sensitiveValues: readonly string[],
): unknown {
  const variants = encodedSensitiveVariants(sensitiveValues);
  const redacted = redactSensitive(value);

  const visit = (entry: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return undefined;
    if (typeof entry === "string") {
      return variants.reduce(
        (text, sensitiveValue) => text.replaceAll(sensitiveValue, REDACTED),
        redactEncodedSensitiveOccurrences(entry, variants),
      );
    }
    if (entry === null || typeof entry !== "object") return entry;
    if (Array.isArray(entry))
      return entry.map((item) => visit(item, depth + 1));
    return Object.fromEntries(
      Object.entries(entry as Record<string, unknown>).map(([key, item]) => [
        key,
        visit(item, depth + 1),
      ]),
    );
  };

  return visit(redacted, 0);
}
