import type { IncomingMessage, ServerResponse } from "node:http";
import type { Options } from "pino-http";
import {
  requestPathForHttpLog,
  shouldOmitHttpRequestBody,
} from "./http-log-policy.js";
import { redactHttpHeaders } from "./http-log-redaction.js";
import { redactSensitive } from "./redact-sensitive.js";

function isNonEmptyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value).length > 0;
}

const ALLOWED_ERROR_CONTEXT_KEYS = new Set([
  "code",
  "name",
  "statusCode",
  "status",
  "path",
  "reason",
]);

function buildSafeErrorContext(error: unknown): Record<string, unknown> | null {
  if (!isNonEmptyRecord(error)) return null;
  const safeRecord: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(error)) {
    if (ALLOWED_ERROR_CONTEXT_KEYS.has(key)) {
      safeRecord[key] = value;
    }
  }
  return isNonEmptyRecord(safeRecord) ? (redactSensitive(safeRecord) as Record<string, unknown>) : null;
}

// pino-http copies res.err (the raw exception the error handler attaches) into
// the log object as `err`. Its message and the first stack lines can carry
// credentials, connection strings, or user payloads, so replace it with the
// error type, allowlisted fields, and stack frames only (no message text).
function buildSafeErr(error: unknown): Record<string, unknown> | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error !== "object") return { type: typeof error };
  const record = error as Record<string, unknown>;
  const ctorName = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const safe: Record<string, unknown> = {
    type: typeof ctorName === "string" && ctorName.length > 0 ? ctorName : "Object",
  };
  const allowlisted = buildSafeErrorContext(
    Object.fromEntries(
      ["code", "name", "statusCode", "status"]
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, record[key]]),
    ),
  );
  if (allowlisted) Object.assign(safe, allowlisted);
  if (typeof record.stack === "string") {
    const frames = record.stack.split("\n").filter((line) => /^\s+at\s/.test(line));
    if (frames.length > 0) safe.stack = frames.join("\n");
  }
  return safe;
}

function withSafeErr(value: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(value, "err")) return value;
  const { err, ...rest } = value;
  const safeErr = buildSafeErr(err);
  return safeErr ? { ...rest, err: safeErr } : rest;
}

function requestUrl(req: unknown): string | undefined {
  const record = req as { originalUrl?: string; url?: string };
  return record.originalUrl ?? record.url;
}

// Routers mounted at /api strip that prefix from req.url, so messages are built
// from originalUrl, or path-token redaction never matches.
function withLoggableUrl(req: IncomingMessage): IncomingMessage {
  return Object.create(req, { url: { value: requestPathForHttpLog(requestUrl(req)) } }) as IncomingMessage;
}

/**
 * Fork hardening for the production request logger (#189), layered over the
 * route policies in logger.ts: no raw error text, no credential path segments,
 * no bodies from credential routes, and header redaction by name pattern.
 */
export function hardenHttpLoggerOptions(options: Options): Options {
  const { serializers = {}, customSuccessMessage, customProps, customErrorObject } = options;
  const successMessage = (req: IncomingMessage, res: ServerResponse, responseTime: number) =>
    customSuccessMessage?.(withLoggableUrl(req), res, responseTime)
      ?? `${req.method} ${requestPathForHttpLog(requestUrl(req))} ${res.statusCode}`;
  return {
    ...options,
    serializers: {
      ...serializers,
      req(req) {
        const { query: _query, params: _params, ...safeReq } =
          (serializers.req?.(req) ?? req) as Record<string, unknown>;
        return {
          ...safeReq,
          url: requestPathForHttpLog(safeReq.url as string | undefined),
          ...(safeReq.headers ? { headers: redactHttpHeaders(safeReq.headers) } : {}),
        };
      },
      res(res) {
        const record = (serializers.res?.(res) ?? res) as Record<string, unknown>;
        return record.headers ? { ...record, headers: redactHttpHeaders(record.headers) } : record;
      },
    },
    customSuccessMessage: successMessage,
    customErrorMessage(req, res) {
      const message = successMessage(req, res, 0);
      // An aborted request already carries its own fixed explanation.
      return req.readableAborted || !res.writableFinished ? message : `${message} — request failed`;
    },
    customProps(req, res) {
      const { errorContext, reqBody, ...props } = (customProps?.(req, res) ?? {}) as Record<string, unknown>;
      const safeContext = buildSafeErrorContext(errorContext);
      const routePath = (req as { route?: { path?: unknown } }).route?.path;
      return {
        ...props,
        ...(safeContext ? { errorContext: safeContext } : {}),
        ...(reqBody === undefined || shouldOmitHttpRequestBody(requestUrl(req)) ? {} : { reqBody }),
        ...(res.statusCode >= 400 && routePath ? { routePath } : {}),
      };
    },
    customErrorObject(req, res, error, value) {
      const safeValue = withSafeErr(value);
      return customErrorObject?.(req, res, error, safeValue) ?? safeValue;
    },
  };
}
