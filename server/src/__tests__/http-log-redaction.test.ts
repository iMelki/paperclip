import { createServer, request as httpRequest } from "node:http";
import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import { pinoHttp } from "pino-http";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { errorHandler } from "../middleware/error-handler.js";
import { testAdapterEnvironmentSchema } from "@paperclipai/shared";
import { createHttpLogger } from "../middleware/logger.js";
import { hardenHttpLoggerOptions } from "../middleware/http-logger.js";
import { isSensitiveHttpHeaderName } from "../middleware/http-log-redaction.js";

it("redacts a routine caller run token on ordinary HTTP routes", async () => {
  const chunks: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
  const app = express();
  app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  await request(app).get("/api/health").set("X-Paperclip-Source-Run-Token", "private-routine-caller-token");
  expect(chunks.join("")).not.toContain("private-routine-caller-token");
});

it("redacts the local board page's operator token", async () => {
  const chunks: string[] = [];
  const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
  const app = express();
  app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  await request(app).get("/api/health").set("X-Paperclip-Local-Operator", "private-local-operator-token");
  expect(chunks.join("")).not.toContain("private-local-operator-token");
});

describe("HTTP logger redaction", () => {
  it.each([200, 400, 500])("keeps connector and observability credentials out of %i logs", async status => {
    const canaries = ["configuration-canary", "signing-canary", "client-canary", "bot-canary", "oauth-code-canary", "provider-echo-canary"];
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((req, res, next) => {
      if (req.path.includes("observability")) res.setHeader("x-provider-echo", canaries[0]);
      if (status === 500) { next(new Error(canaries.join(" "))); return; }
      res.status(status).json({ ok: status === 200 });
    });
    app.use(errorHandler);
    const responses = [];
    for (const suffix of ["registration", "install", "resume"]) {
      responses.push(await request(app).post(`/api/chat-endpoints/endpoint/slack/${suffix}`).send({
        credentials: { configurationToken: canaries[0], signingSecret: canaries[1], clientSecret: canaries[2], botToken: canaries[3] },
      }));
    }
    responses.push(await request(app).get("/api/chat-slack/oauth/callback").query({ code: canaries[4], error_description: canaries[5] }));
    responses.push(await request(app).put("/api/companies/company/observability").query({ unexpected: canaries[2] }).set("x-diagnostic", canaries[3]).send({
      credentials: { mode: "replace", apiKey: canaries[0] },
      unexpected: canaries[1],
    }));
    responses.push(await request(app).put("/api/companies/company/observability").send({
      credentials: { mode: "replace", headers: [{ name: "x-custom", value: canaries[1] }] },
      unexpected: canaries[0],
    }));
    for (const response of responses) expect(response.status).toBe(status);
    const output = JSON.stringify({ logs: chunks, responses: responses.map(response => response.body) });
    for (const canary of canaries) expect(output).not.toContain(canary);
  });
  it.each([200,400,500])("keeps Muse OAuth and task payloads out of %i diagnostics",async status=>{
    const chunks:string[]=[];
    const stream=new Writable({write(chunk,_encoding,callback){chunks.push(chunk.toString());callback();}});
    const app=express();app.use(createHttpLogger(pino({redact:[...HTTP_LOG_REDACT_PATHS]},stream)));app.use(express.json());
    const canary="private-muse-payload-canary";
    app.use((_req,res)=>{res.setHeader("Location","https://client.example/callback?code="+canary);res.setHeader("x-provider-prose",canary);if(status>=400)(res as any).err=new Error(canary);res.status(status).json({error:status>=400?"invalid_request":undefined});});
    await request(app).get("/api/muse/v1/oauth/authorize").query({pairing_ticket:canary,state:canary}).set("Referer","https://client.example/?code="+canary);
    for(const path of ["/api/muse/v1/oauth/token","/api/muse/v1/commands","/api/muse/unknown/"+canary])await request(app).post(path).set("Authorization","Bearer "+canary).send({code:canary,code_verifier:canary,refresh_token:canary,arguments:{description:canary}});
    const output=chunks.join("");expect(output).not.toContain(canary);
    const logs=chunks.flatMap(chunk=>chunk.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)));
    expect(logs.length).toBe(4);for(const log of logs){expect(log.req.url).toBe("/api/muse/:protocol");if(status>=400)expect(log.reqBody).toBe("[REDACTED]");}
  });

  it("redacts inbound MCP OAuth codes, PKCE verifiers, refresh tokens and redirect credentials", async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/mcp/paperclip", (_req, res) => res.status(400).json({ error: "invalid_request" }));
    app.post("/mcp/oauth/token", (_req, res) => res.status(400).json({ error: "invalid_grant" }));
    app.get("/mcp/oauth/authorize", (_req, res) => res.redirect("https://client.example/callback?code=redirect-canary"));
    await request(app).post("/mcp/oauth/token").send({ code: "code-canary", code_verifier: "pkce-canary", refresh_token: "refresh-canary" });
    await request(app).get("/mcp/oauth/authorize?state=state-canary");
    await request(app).post("/mcp/paperclip").send({ params: { delivery: { url: "https://receiver.example/callback-path-canary", secret: "whsec_callback-secret-canary" }, _meta: { "ai.paperclip/cloudAuthority": { token: "cloud-authority-canary" } } } });
    expect(chunks.join("")).not.toMatch(/callback-path-canary|callback-secret-canary|cloud-authority-canary/);
    expect(chunks.join("")).not.toMatch(/code-canary|pkce-canary|refresh-canary|redirect-canary|state-canary/);
  });

  it.each([[400, "/api/companies/company/agent-commentary"], [503, "/API/COMPANIES/company/AGENT-COMMENTARY"], [503, "http://localhost/api/companies/company/agent-commentary"]] as const)("keeps rejected commentary content out of %i diagnostics for %s", async (status, url) => {
    const canary = "private-agent-commentary-canary";
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use(express.json());
    app.post("/api/companies/:companyId/agent-commentary", (_req, res) => {
      if (status === 503) (res as any).err = new Error(`Driver echoed ${canary}`);
      res.status(status).end();
    });
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test listener");
      await new Promise<void>((resolve, reject) => {
        const client = httpRequest({ hostname: "127.0.0.1", port: address.port, method: "POST", path: url, headers: { "content-type": "application/json" } }, res => {
          expect(res.statusCode).toBe(status);
          res.resume(); res.on("end", resolve);
        });
        client.on("error", reject);
        client.end(JSON.stringify({ body: canary, unexpected: canary }));
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    const output = chunks.join("");
    expect(output).not.toContain(canary);
    expect(JSON.parse(output.trim()).reqBody).toBe("[REDACTED]");
  });
  it.each([
    { method: "POST", path: "/api/routine-triggers/public/private-url-canary/fire" },
    { method: "PUT", path: "/api/routine-triggers/public/private-url-canary/fire" },

    {
      method: "POST",
      path: "http://provider.invalid/api/chat-webhooks/../private-url-canary",
    },
    { method: "GET", path: "/api/chat-webhooks/private-url-canary/slack/" },
    { method: "PUT", path: "/API/CHAT-WEBHOOKS/private-url-canary/SLACK" },
    { method: "PATCH", path: "/api/chat-webhooks//private-url-canary" },
    { method: "DELETE", path: "/api/chat-webhooks/private-url-canary/%XX" },
    {
      method: "POST",
      path: "/api/chat-webhooks/private-url-canary/slack/extra",
    },
    { method: "POST", path: "/api/chat-webhooks?payload=private-url-canary" },
    {
      method: "POST",
      path: "http://provider.invalid/api/chat-webhooks/private-url-canary/slack?token=private-url-canary",
    },
  ])(
    "keeps malformed/rejected webhook $method requests content-free",
    async ({ method, path }) => {
      const privateText = "private-rejected-method-body-canary";
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(
        createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
      );
      app.use(express.raw({ type: "*/*" }));
      app.use((_req, res) => {
        (res as any).err = new Error(`SDK error echoed ${privateText}`);
        res.setHeader("x-provider-prose", privateText);
        res.status(405).end();
      });
      const server = createServer(app);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("Fixture listener unavailable");
        const body = JSON.stringify({ text: privateText });
        await new Promise<void>((resolve, reject) => {
          const client = httpRequest(
            {
              hostname: "127.0.0.1",
              port: address.port,
              method,
              path,
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
                "x-provider-prose": privateText,
              },
            },
            (res) => {
              expect(res.statusCode).toBe(405);
              res.resume();
              res.on("end", resolve);
            },
          );
          client.on("error", reject);
          client.end(body);
        });
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
      const output = chunks.join("");
      expect(output).not.toContain(privateText);
      expect(output).not.toContain("private-url-canary");
      expect(output).not.toContain("provider.invalid");
      const log = JSON.parse(output.trim());
      expect(log.req).toMatchObject({
        method,
        url: path.includes("routine-triggers") ? "/api/routine-triggers/public/:publicId/fire" : "/api/chat-webhooks/:publicId/:provider",
      });
      expect(log.reqBody).toBe("[REDACTED]");
      expect(log.err.message).toBe("Chat webhook request failed");
      expect(log.res).toEqual({ statusCode: 405 });
      expect(log.responseTime).toEqual(expect.any(Number));
    },
  );

  it.each(
    ["raw-json", "raw-form", "raw-text", "parsed-json", "parsed-form"].flatMap(
      (bodyKind) =>
        ["warning", "context-error", "bare-sdk-error"].flatMap((failureMode) =>
          [false, true].map((mountedLogger) => ({
            bodyKind,
            failureMode,
            mountedLogger,
          })),
        ),
    ),
  )(
    "omits private webhook input: $bodyKind / $failureMode / mounted=$mountedLogger",
    async ({ bodyKind, failureMode, mountedLogger }) => {
      const canaries = {
        text: "private-chat-text-canary-9024",
        filename: "private-file-name-canary-7731.txt",
        token: "private-webhook-token-canary-2342",
        sdk: "private-sdk-prose-canary-1148",
      };
      const payload = {
        text: canaries.text,
        files: [{ name: canaries.filename }],
        token: canaries.token,
      };
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
      const app = express();
      const routes = express.Router();
      if (mountedLogger) routes.use(createHttpLogger(testLogger));
      else app.use(createHttpLogger(testLogger));
      routes.use(
        bodyKind === "parsed-json"
          ? express.json()
          : bodyKind === "parsed-form"
            ? express.urlencoded({ extended: false })
            : bodyKind === "raw-text"
              ? express.text({ type: "*/*" })
              : express.raw({ type: "*/*" }),
      );
      routes.post("/chat-webhooks/:publicId/:provider", (req, res) => {
        res.setHeader("x-provider-diagnostic", canaries.sdk);
        const sdkError = Object.assign(
          new Error(`${canaries.sdk}: ${canaries.text} ${canaries.token}`),
          {
            name: canaries.filename,
            request: { body: req.body },
            response: { data: canaries.text },
          },
        );
        if (failureMode === "context-error") {
          (res as any).__errorContext = {
            error: {
              message: sdkError.message,
              stack: sdkError.stack,
              name: sdkError.name,
              raw: sdkError,
            },
            reqBody: req.body,
            reqParams: { ...req.params, private: canaries.filename },
            reqQuery: { text: canaries.text },
          };
        }
        if (failureMode !== "warning") (res as any).err = sdkError;
        res.status(failureMode === "warning" ? 401 : 503).end();
      });
      app.use("/api", routes);
      const contentType = bodyKind.includes("form")
        ? "application/x-www-form-urlencoded"
        : bodyKind === "raw-text"
          ? "text/plain"
          : "application/json";
      const wireBody = bodyKind.includes("form")
        ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
        : JSON.stringify(payload);
      const response = await request(app)
        .post("/api/chat-webhooks/endpoint-1/slack")
        .set("Content-Type", contentType)
        .send(wireBody);
      expect(response.status).toBe(failureMode === "warning" ? 401 : 503);
      const output = chunks.join("");
      const log = JSON.parse(output.trim());
      // Structural absence catches Buffer's numeric-byte representation too;
      // matching plaintext canaries alone would miss that encoding of the body.
      expect(log.reqBody).toBe("[REDACTED]");
      expect(log.reqParams).toBeUndefined();
      expect(log.req.body).toBeUndefined();
      expect(log.req.params).toBeUndefined();
      expect(log.req.query).toBeUndefined();
      expect(log.req.method).toBe("POST");
      expect(log.res.statusCode).toBe(response.status);
      expect(log.res.headers).toBeUndefined();
      expect(log.responseTime).toEqual(expect.any(Number));
      expect(log.level).toBe(failureMode === "warning" ? 40 : 50);
      for (const canary of Object.values(canaries))
        expect(output).not.toContain(canary);
      if (failureMode !== "warning") {
        expect(log.msg).toMatch(/503 — request failed$/);
        expect(log.err.message).toBe("Chat webhook request failed");
        expect(log.err.request).toBeUndefined();
        expect(log.errorContext).toEqual({ name: "Error" });
      }
    },
  );

  it.each(["slack", "github", "discord", "telegram", "microsoft-teams"])(
    "keeps %s webhook request serialization and error-handler SDK prose content-free",
    async (provider) => {
      const privateText = "private-serialized-webhook-text-canary-8124";
      const privateFile = "private-serialized-webhook-file-canary-2443.png";
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      const routes = express.Router();
      routes.use(express.raw({ type: "*/*" }));
      routes.use(
        createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
      );
      routes.post("/chat-webhooks/:publicId/:provider", (req, _res, next) => {
        (req.params as Record<string, string>).extra = privateFile;
        req.log.warn({ req }, "Webhook fixture rejected");
        const error = Object.assign(new Error(`SDK echoed ${privateText}`), {
          name: privateFile,
        });
        next(error);
      });
      app.use("/api", routes);
      app.use(errorHandler);
      const response = await request(app)
        .post(`/api/chat-webhooks/endpoint-1/${provider}`)
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ text: privateText, file: privateFile }));
      expect(response.status).toBe(500);
      const output = chunks.join("");
      expect(output).not.toContain(privateText);
      expect(output).not.toContain(privateFile);
      const logs = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(logs).toHaveLength(2);
      for (const log of logs) {
        expect(log.req.method).toBe("POST");
        expect(log.req.params).toBeUndefined();
        expect(log.req.body).toBeUndefined();
      }
      expect(logs[1].res.statusCode).toBe(500);
      expect(logs[1].reqBody).toBe("[REDACTED]");
      expect(logs[1].errorContext).toEqual({ name: "Error" });
      expect(logs[1].err.message).toBe("Chat webhook request failed");
    },
  );

  it("preserves ordinary request diagnostics outside the exact webhook route", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(express.json());
    app.use(
      createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
    );
    app.post("/api/issues/:id", (req, res) => {
      (res as any).__errorContext = {
        error: { name: "Error", message: "ordinary diagnostic" },
        reqBody: req.body,
        reqParams: req.params,
      };
      res.status(422).end();
    });
    await request(app)
      .post("/api/issues/issue-1")
      .send({ title: "ordinary task", token: "redact-me" });
    const log = JSON.parse(chunks.join("").trim());
    expect(log.reqBody).toEqual({
      title: "ordinary task",
      token: "[REDACTED]",
    });
    expect(log.reqParams).toEqual({ id: "issue-1" });
    expect(log.errorContext).toEqual({
      name: "Error",
      message: "ordinary diagnostic",
    });
  });

  it("defines the HTTP auth and cookie header paths that must be redacted", () => {
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.authorization");
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.cookie");
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["set-cookie"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('res.headers["set-cookie"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain(
      'req.headers["proxy-authorization"]',
    );
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-csrf-token"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-xsrf-token"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-api-key"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.referer");
    expect(HTTP_LOG_REDACT_PATHS).toContain("req.headers.referrer");
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-forwarded-uri"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-original-url"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain('req.headers["x-rewrite-url"]');
    expect(HTTP_LOG_REDACT_PATHS).toContain("res.headers.location");
  });

  it("classifies credential header names by pattern, case-insensitive", () => {
    for (const name of [
      "authorization",
      "Proxy-Authorization",
      "cookie",
      "Set-Cookie",
      "x-api-key",
      "x-csrf-token",
      "x-openclaw-token",
      "X-OpenClaw-Auth",
      "x-paperclip-cloud-tenant-token",
      "x-paperclip-tool-gateway-token",
      "x-paperclip-dev-server-status-token",
      "x-paperclip-signature",
      "X-Hub-Signature-256",
      "x-auth-token",
      "x-access-token",
      "x-webhook-secret",
      "x-service-key",
    ]) {
      expect(isSensitiveHttpHeaderName(name), name).toBe(true);
    }
    for (const name of ["accept", "content-type", "user-agent", "x-request-id", "keep-alive", "host"]) {
      expect(isSensitiveHttpHeaderName(name), name).toBe(false);
    }
    expect(HTTP_LOG_REDACT_PATHS).toContain(
      'req.headers["x-telegram-bot-api-secret-token"]',
    );
    expect(HTTP_LOG_REDACT_PATHS).toContain("reqBody.credentials");
    expect(HTTP_LOG_REDACT_PATHS).toContain("reqBody.credentialValues");
    expect(HTTP_LOG_REDACT_PATHS).toContain("errorContext.details.credentials");
  });

  it("redacts request and response header secrets from pino-http output", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const httpLogger = pinoHttp({ logger });
    const server = createServer((req, res) => {
      httpLogger(req, res);
      res.setHeader("set-cookie", "sid=response-secret");
      res.setHeader("location", "/oauth/callback?code=location-query-secret");
      res.end("ok");
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected server to listen on an ephemeral TCP port");
      }

      await new Promise<void>((resolve, reject) => {
        const client = httpRequest(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/api/chat-webhooks/endpoint-1/telegram",
            headers: {
              authorization: "Bearer auth-secret",
              cookie: "sid=request-secret",
              "set-cookie": "proxy-secret",
              referer: "https://paperclip.test/onboarding?code=referer-query-secret",
              referrer: "https://paperclip.test/onboarding?token=referrer-query-secret",
              "x-forwarded-uri": "/onboarding?code=forwarded-query-secret",
              "x-original-url": "/onboarding?token=original-query-secret",
              "x-rewrite-url": "/onboarding?signature=rewrite-query-secret",
              "x-telegram-bot-api-secret-token":
                "telegram-webhook-canary-534c28",
            },
          },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        client.on("error", reject);
        client.end();
      });

      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    expect(output).not.toMatch(
      /auth-secret|request-secret|proxy-secret|response-secret|telegram-webhook-canary-534c28/,
    );

    const log = JSON.parse(output.trim()) as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };
    expect(log.req.headers.authorization).toBe("[Redacted]");
    expect(log.req.headers.cookie).toBe("[Redacted]");
    expect(log.req.headers["set-cookie"]).toBe("[Redacted]");
    expect(log.req.headers.referer).toBe("[Redacted]");
    expect(log.req.headers.referrer).toBe("[Redacted]");
    expect(log.req.headers["x-forwarded-uri"]).toBe("[Redacted]");
    expect(log.req.headers["x-original-url"]).toBe("[Redacted]");
    expect(log.req.headers["x-rewrite-url"]).toBe("[Redacted]");
    expect(log.req.headers["x-telegram-bot-api-secret-token"]).toBe(
      "[Redacted]",
    );
    expect(log.res.headers["set-cookie"]).toBe("[Redacted]");
    expect(log.res.headers.location).toBe("[Redacted]");
  });

  it("removes query secrets from success and error request logs", async () => {
    const successCanary = "success-query-canary-must-not-reach-pino";
    const contextQueryCanary = "context-query-canary-must-not-reach-pino";
    const requestQueryCanary = "request-query-canary-must-not-reach-pino";
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({}, stream);
    const httpLogger = createHttpLogger(logger, hardenHttpLoggerOptions);
    const app = express();
    app.use(httpLogger);
    app.get("/success", (_req, res) => {
      res.status(200).send("done");
    });
    app.get("/failure-context", (_req, res) => {
      (res as typeof res & {
        __errorContext?: { error: { message: string }; reqQuery: Record<string, string> };
      }).__errorContext = {
        error: { message: "context failure" },
        reqQuery: { code: contextQueryCanary },
      };
      res.status(500).send("done");
    });
    app.get("/failure-request", (_req, res) => {
      (res as typeof res & { err?: Error }).err = new Error("request failure");
      res.status(500).send("done");
    });
    const server = createServer(app);

    const send = (path: string) => new Promise<void>((resolve, reject) => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected server to listen on an ephemeral TCP port"));
        return;
      }
      const client = httpRequest(
        { hostname: "127.0.0.1", port: address.port, path },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      client.on("error", reject);
      client.end();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      await send(`/success?access_token=${successCanary}`);
      await send(`/failure-context?code=${contextQueryCanary}`);
      await send(`/failure-request?code=${requestQueryCanary}`);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    expect(output).not.toContain(successCanary);
    expect(output).not.toContain(contextQueryCanary);
    expect(output).not.toContain(requestQueryCanary);
    const logs = output.trim().split("\n").map((line) => JSON.parse(line)) as Array<{
      msg: string;
      req: { url: string; query?: unknown; params?: unknown };
    }>;
    expect(logs).toHaveLength(3);
    expect(logs[0]).toMatchObject({
      msg: "GET /success 200",
      req: { url: "/success" },
    });
    expect(logs[1]).toMatchObject({
      msg: "GET /failure-context 500 — request failed",
      req: { url: "/failure-context" },
    });
    expect(logs[2]).toMatchObject({
      msg: "GET /failure-request 500 — request failed",
      req: { url: "/failure-request" },
    });
    expect(logs.every((log) => log.req.query === undefined && log.req.params === undefined)).toBe(true);
  });

  it("allowlists safe errorContext properties and drops unredacted raw error details and secret messages", async () => {
    const rawSecretMessage = "raw-secret-message-canary-must-not-reach-pino";
    const nestedSecretDetails = "nested-secret-details-canary-must-not-reach-pino";
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({}, stream);
    const httpLogger = createHttpLogger(logger, hardenHttpLoggerOptions);
    const app = express();
    app.use(httpLogger);
    app.get("/error-context-check", (_req, res) => {
      (res as any).__errorContext = {
        error: {
          code: "test_error_code",
          name: "TestError",
          statusCode: 400,
          status: 400,
          path: "/test/path",
          reason: "safe_reason",
          message: rawSecretMessage,
          details: { secret: nestedSecretDetails },
          raw: { apiKey: "secret-key" },
        },
      };
      res.status(400).send("failed");
    });
    const server = createServer(app);

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address() as any;
      await new Promise<void>((resolve, reject) => {
        const client = httpRequest(
          { hostname: "127.0.0.1", port: address.port, path: "/error-context-check" },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        client.on("error", reject);
        client.end();
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    expect(output).not.toContain(rawSecretMessage);
    expect(output).not.toContain(nestedSecretDetails);
    expect(output).not.toContain("secret-key");

    const parsed = JSON.parse(output.trim()) as {
      msg: string;
      errorContext?: Record<string, unknown>;
    };
    expect(parsed.msg).toBe("GET /error-context-check 400");
    expect(parsed.errorContext).toEqual({
      code: "[REDACTED]",
      name: "TestError",
      statusCode: 400,
      status: 400,
      path: "/test/path",
      reason: "safe_reason",
    });
  });

  it("does not emit supported camelCase adapter credentials on a rejected request", async () => {
    const canaries = {
      token: "openclaw-auth-canary-must-not-reach-pino",
      devicePrivateKeyPem: "openclaw-pem-canary-must-not-reach-pino",
      githubToken: "github-canary-must-not-reach-pino",
      clientSecret: "client-secret-canary-must-not-reach-pino",
      accessToken: "access-token-canary-must-not-reach-pino",
      privateKey: "private-key-canary-must-not-reach-pino",
      plainBinding: "plain-binding-canary-must-not-reach-pino",
      apiBaseUrl: "https://url-user:url-pass@example.test/run?token=url-query-canary#url-fragment-canary",
      redirectUri: "https://example.test/callback?code=redirect-query-canary",
    };
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({}, stream);
    const httpLogger = createHttpLogger(logger, hardenHttpLoggerOptions);
    const app = express();
    app.use(express.json());
    app.use(httpLogger);
    app.post("/companies/:companyId/agent-hires", (_req, res) => {
      res.status(422).send("rejected");
    });
    const server = createServer(app);
    const requestBody = {
      adapterConfig: {
        token: canaries.token,
        devicePrivateKeyPem: canaries.devicePrivateKeyPem,
        githubToken: canaries.githubToken,
        clientSecret: canaries.clientSecret,
        accessToken: canaries.accessToken,
        privateKey: canaries.privateKey,
        apiBaseUrl: canaries.apiBaseUrl,
        redirectUri: canaries.redirectUri,
        env: {
          DISPLAY_NAME: { type: "plain", value: canaries.plainBinding },
        },
        monkey: "banana",
        tokenCount: 42,
      },
    };

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected server to listen on an ephemeral TCP port");
      }

      await new Promise<void>((resolve, reject) => {
        const client = httpRequest(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/companies/company-1/agent-hires",
            method: "POST",
            headers: { "content-type": "application/json" },
          },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        client.on("error", reject);
        client.end(JSON.stringify(requestBody));
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    for (const canary of Object.values(canaries)) {
      expect(output).not.toContain(canary);
    }
    const log = JSON.parse(output.trim()) as {
      reqBody: { adapterConfig: Record<string, unknown> };
    };
    expect(log.reqBody.adapterConfig).toEqual({
      token: "[REDACTED]",
      devicePrivateKeyPem: "[REDACTED]",
      githubToken: "[REDACTED]",
      clientSecret: "[REDACTED]",
      accessToken: "[REDACTED]",
      privateKey: "[REDACTED]",
      apiBaseUrl: "https://example.test/run",
      redirectUri: "https://example.test/callback",
      env: {
        DISPLAY_NAME: { type: "plain", value: "[REDACTED]" },
      },
      monkey: "banana",
      tokenCount: 42,
    });
  });

  it("omits rejected credential and secret-write bodies plus claim path credentials", async () => {
    const claimPathCanary = "claim-path-canary-must-not-reach-pino";
    const claimCodeCanary = "claim-code-canary-must-not-reach-pino";
    const directValueCanary = "secret-value-canary-must-not-reach-pino";
    const plainBindingCanary = "secret-binding-canary-must-not-reach-pino";
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({}, stream);
    const httpLogger = createHttpLogger(logger, hardenHttpLoggerOptions);
    const app = express();
    app.use(express.json());
    app.use(httpLogger);
    app.post("/api/board-claim/:token/claim", (_req, res) => {
      res.status(422).send("rejected");
    });
    app.post("/api/companies/:companyId/secrets", (_req, res) => {
      res.status(422).send("rejected");
    });
    const server = createServer(app);

    const send = (path: string, body: Record<string, unknown>) => new Promise<void>((resolve, reject) => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected server to listen on an ephemeral TCP port"));
        return;
      }
      const client = httpRequest(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path,
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      client.on("error", reject);
      client.end(JSON.stringify(body));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      await send(`/API/Board-Claim/${claimPathCanary}/claim`, {
        code: claimCodeCanary,
        label: "claim diagnostic",
      });
      await send("/API/companies/company-1/SECRETS", {
        value: directValueCanary,
        env: {
          DISPLAY_NAME: { type: "plain", value: plainBindingCanary },
        },
        label: "secret diagnostic",
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }

    const output = chunks.join("");
    for (const canary of [
      claimPathCanary,
      claimCodeCanary,
      directValueCanary,
      plainBindingCanary,
    ]) {
      expect(output).not.toContain(canary);
    }
    const logs = output.trim().split("\n").map((line) => JSON.parse(line)) as Array<{
      req: { url: string };
      reqBody?: unknown;
    }>;
    expect(logs).toHaveLength(2);
    expect(logs[0].req.url).toBe("/API/Board-Claim/[REDACTED]/claim");
    expect(logs[0].reqBody).toBeUndefined();
    expect(logs[1].reqBody).toBeUndefined();
  });

  it.each([200, 401, 403, 500])("redacts Runner tool scope credentials from HTTP %i logs", async status => {
    const capability = "runner-tool-scope-capability-canary";
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    const path = "/mcp/native-runs/00000000-0000-4000-8000-000000000762";
    app.post(path, (_req, res) => { res.status(status).json({ status }); });

    await request(app).post(path)
      .set("X-Paperclip-Runner-Scope-Token", "Bearer " + capability)
      .send({}).expect(status);

    expect(chunks.join("")).not.toContain(capability);
    const log = JSON.parse(chunks.join("").trim());
    expect(log.req.headers["x-paperclip-runner-scope-token"]).toBe("[Redacted]");
    expect(log.req.url).toBe(path);
    expect(log.res.statusCode).toBe(status);
  });

  it.each([200, 403, 500])("redacts runtime GitHub capabilities from HTTP %i logs", async (status) => {
    const capability = "runtime-github-capability-canary";
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.post("/runtime-tools/github/credentials", (_req, res) => {
      res.status(status).json({ status });
    });

    await request(app)
      .post("/runtime-tools/github/credentials")
      .set("X-Paperclip-Github-Capability", capability)
      .send({})
      .expect(status);

    const output = chunks.join("");
    expect(output).not.toContain(capability);
    const log = JSON.parse(output.trim());
    expect(log.req.headers["x-paperclip-github-capability"]).toBe("[Redacted]");
    expect(log.req.url).toBe("/runtime-tools/github/credentials");
    expect(log.res.statusCode).toBe(status);
  });

  it.each([200, 403, 500])("redacts cloud credentials and assertions from HTTP %i logs", async (status) => {
    const headers = {
      "X-Paperclip-Cloud-Tenant-Token": "cloud-tenant-token-canary",
      "X-Paperclip-Cloud-Session-Id": "cloud-session-id-canary",
      "X-Paperclip-Cloud-Runtime-Identity": "cloud-runtime-identity-canary",
      "X-Paperclip-Cloud-Control": "cloud-control-canary",
    };
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.get("/api/companies", (_req, res, next) => {
      if (status === 403) {
        next(new HttpError(403, "Cloud tenant authentication required"));
        return;
      }
      if (status === 500) {
        next(new Error("Synthetic cloud request failure"));
        return;
      }
      res.status(status).json({ status });
    });
    app.use(errorHandler);

    const response = await request(app).get("/api/companies").set(headers).expect(status);
    if (status === 403) {
      expect(response.body).toEqual({ error: "Cloud tenant authentication required" });
    } else if (status === 500) {
      expect(response.body).toEqual({ error: "Internal server error" });
    }

    const output = chunks.join("");
    const log = JSON.parse(output.trim());
    for (const [header, secret] of Object.entries(headers)) {
      expect(output).not.toContain(secret);
      expect(log.req.headers[header.toLowerCase()]).toBe("[Redacted]");
    }
    expect(log.req.method).toBe("GET");
    expect(log.req.url).toBe("/api/companies");
    expect(log.res.statusCode).toBe(status);
    expect(log.level).toBe(status === 500 ? 50 : status === 403 ? 40 : 30);
    if (status === 500) {
      expect(log.errorContext.message).toBe("Synthetic cloud request failure");
      expect(log.err.message).toBe("Synthetic cloud request failure");
    }
  });

  it("drops OAuth callback query data from the message and structured request", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const app = express();
    app.use(createHttpLogger(testLogger));
    app.get("/api/tools/oauth/callback", (_req, res) => {
      res.status(400).json({ error: "callback rejected" });
    });

    const authorizationCode = "oauth-code-canary-61a88f";
    const providerProse = "provider-prose-canary-2087e2";
    const providerUriCanary = "provider-uri-canary-d91ac4";
    const response = await request(app)
      .get("/api/tools/oauth/callback")
      .query({
        code: authorizationCode,
        error_description: providerProse,
        error_uri: `https://provider.example/error?detail=${providerUriCanary}`,
      });

    expect(response.status).toBe(400);
    const output = chunks.join("");
    expect(output).not.toMatch(
      new RegExp(`${authorizationCode}|${providerProse}|${providerUriCanary}`),
    );

    const log = JSON.parse(output.trim()) as {
      msg: string;
      req: { method: string; url: string; query?: unknown };
      reqQuery?: unknown;
    };
    expect(log.msg).toBe("GET /api/tools/oauth/callback 400");
    expect(log.req).toMatchObject({
      method: "GET",
      url: "/api/tools/oauth/callback",
    });
    expect(log.req.query).toBeUndefined();
    expect(log.reqQuery).toBeUndefined();
  });

  it.each([400, 403, 409, 429, 500])("keeps tool-call arguments out of %i logs", async status => {
    const canaries = ["recipient-canary@example.com", "mail-body-canary", "doc-text-canary"];
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((_req, _res, next) => next(new HttpError(status, "Tool call failed")));
    app.use(errorHandler);
    const paths = [
      "/api/tool-gateway/tools/call",
      "/api/tool-gateway/gateways/gateway-1/mcp",
      "/mcp/gateways/public-gateway-1",
      "/mcp/native-runs/run-1",
      "/mcp/runtime-tools",
      "/mcp/runner",
      "/api/mcp/project-tools",
      "/api/issues/issue-1/mcp-app-views/view-1/tool-calls",
      "/api/tool-connections/connection-1/test-calls",
      "/API/Tool-Gateway/Tools/Call/",
    ];
    for (const path of paths) {
      const response = await request(app).post(path).send({
        toolName: "gmail.create_draft",
        parameters: { to: [canaries[0]], body: canaries[1] },
        params: { arguments: { text: canaries[2] } },
      });
      expect(response.status).toBe(status);
    }
    const output = chunks.join("");
    for (const canary of canaries) expect(output).not.toContain(canary);
    const logs = chunks.flatMap(chunk => chunk.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
    expect(logs).toHaveLength(paths.length);
    for (const log of logs) expect(log.reqBody).toBe("[REDACTED]");
  });

  it("keeps request bodies on other failed routes", async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((_req, _res, next) => next(new HttpError(409, "Conflict")));
    app.use(errorHandler);
    await request(app).post("/api/tool-gateway/sessions").send({ agentId: "agent-1" });
    const log = JSON.parse(chunks.join("").trim()) as { reqBody: unknown };
    expect(log.reqBody).toEqual({ agentId: "agent-1" });
  });

  it("redacts failed secret payload values from structured request logs", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(testLogger));
    app.post("/api/companies/:companyId/secrets", (_req, res) => {
      res.status(422).json({ error: "validation failed" });
    });

    const response = await request(app)
      .post("/api/companies/company-1/secrets")
      .send({
        name: "OpenAI",
        value: "value-canary-4c845d",
        metadata: { token: "token-canary-902ffc" },
      });

    expect(response.status).toBe(422);
    const output = chunks.join("");
    expect(output).not.toMatch(/value-canary-4c845d|token-canary-902ffc/);

    const log = JSON.parse(output.trim()) as {
      reqBody: Record<string, unknown>;
    };
    expect(log.reqBody).toEqual({
      name: "OpenAI",
      value: "[REDACTED]",
      metadata: { token: "[REDACTED]" },
    });
  });

  it("redacts every credential from serialized chat setup 422 and 500 logs", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const testLogger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);
    const app = express();
    app.use(express.json());
    app.use(createHttpLogger(testLogger));
    const routes = express.Router();
    routes.post("/chat-endpoints/:endpointId/setup", (req, res, next) => {
      const mode = req.header("x-test-mode");
      if (mode === "generic-500") {
        const error = new Error(
          `synthetic provider failure echoed ${req.body.credentials.botToken}`,
        );
        error.name = `SecretName-${req.body.credentials.signingSecret}`;
        next(error);
        return;
      }
      if (mode === "http-500") {
        next(
          new HttpError(
            500,
            `synthetic HTTP failure echoed ${req.body.credentials.webhookSecret}`,
            { credentials: req.body.credentials },
          ),
        );
        return;
      }
      next(
        new HttpError(
          422,
          `synthetic validation failure echoed ${req.body.credentials.privateKey}`,
          { credentials: req.body.credentials },
        ),
      );
    });
    routes.post(
      "/chat-endpoints/:endpointId/setup-secret",
      (req, _res, next) => {
        next(
          new Error(`synthetic rotation failure echoed ${req.body.bot_token}`),
        );
      },
    );
    app.use("/api", routes);
    app.use(errorHandler);

    const credentials = {
      botToken: "bot-token-canary-bf231a",
      signingSecret: "signing-secret-canary-0f861d",
      webhookSecret: "webhook-secret-canary-54c112",
      privateKey: "private-key-canary-26ec43",
      clientSecret: "client-secret-canary-944088",
      arbitraryFutureCredential: "future-credential-canary-5e6941",
    };
    const outsideEnvelope = {
      bot_token: "snake-bot-canary-512c31",
      signing_secret: "snake-signing-canary-efb11f",
      webhook_secret: "snake-webhook-canary-415b14",
      secret_token: "snake-secret-token-canary-3ba19f",
      app_secret: "snake-app-canary-fd29eb",
      application_secret: "snake-application-canary-42bc91",
    };
    const canaries = [
      ...Object.values(credentials),
      ...Object.values(outsideEnvelope),
    ];

    const validationResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup")
      .send({ action: "configure", credentials, diagnostic: outsideEnvelope });
    const genericCrashResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup")
      .set("x-test-mode", "generic-500")
      .send({ action: "configure", credentials, diagnostic: outsideEnvelope });
    const httpCrashResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup")
      .set("x-test-mode", "http-500")
      .send({ action: "configure", credentials, diagnostic: outsideEnvelope });
    const setupSecretCrashResponse = await request(app)
      .post("/api/chat-endpoints/endpoint-1/setup-secret")
      .send({ bot_token: outsideEnvelope.bot_token });

    expect(validationResponse.status).toBe(422);
    expect(genericCrashResponse.status).toBe(500);
    expect(httpCrashResponse.status).toBe(500);
    expect(setupSecretCrashResponse.status).toBe(500);
    for (const response of [
      validationResponse,
      genericCrashResponse,
      httpCrashResponse,
      setupSecretCrashResponse,
    ]) {
      for (const canary of canaries) {
        expect(JSON.stringify(response.body)).not.toContain(canary);
      }
    }
    expect(validationResponse.body).toMatchObject({
      error: "synthetic validation failure echoed [REDACTED]",
      details: { credentials: "[REDACTED]" },
    });
    expect(httpCrashResponse.body).toEqual({ error: "Internal server error" });
    const output = chunks.join("");
    for (const canary of canaries) {
      expect(output).not.toContain(canary);
    }

    const logs = output
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)) as Array<{
      msg: string;
      res: { statusCode: number };
      req: { url: string };
      reqBody: Record<string, unknown>;
      errorContext?: Record<string, unknown>;
    }>;
    expect(logs).toHaveLength(4);
    const setupLogs = logs.filter((log) => log.req.url.endsWith("/setup"));
    expect(setupLogs).toHaveLength(3);
    for (const log of setupLogs) {
      expect(log.reqBody).toEqual({
        action: "configure",
        credentials: "[Redacted]",
        diagnostic: Object.fromEntries(
          Object.keys(outsideEnvelope).map((key) => [key, "[REDACTED]"]),
        ),
      });
    }
    const crashLogs = logs.filter((log) => log.res.statusCode === 500);
    expect(crashLogs).toHaveLength(3);
    for (const log of crashLogs) {
      expect(log.msg).toMatch(/ 500 — request failed$/);
      expect(log.errorContext).toEqual({ name: "Error" });
    }
    expect(
      logs.find((log) => log.req.url.endsWith("/setup-secret"))?.reqBody,
    ).toEqual({
      bot_token: "[REDACTED]",
    });
  });

  it.each([400, 500])(
    "redacts the complete probe credential container on HTTP %s",
    async (status) => {
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const app = express();
      app.use(express.json());
      app.use(
        createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)),
      );
      app.post("/probe", (req, res) => {
        if (status === 500) {
          (res as any).__errorContext = {
            error: { message: "probe failed" },
            reqBody: req.body,
          };
        }
        res.status(status).json({ error: "probe failed" });
      });
      const keys = Object.keys(
        testAdapterEnvironmentSchema.shape.testCredentials.unwrap().shape,
      );
      const credentials = Object.fromEntries(
        [...keys, "UNKNOWN_PROVIDER_KEY"].map((key) => [key, `canary-${key}`]),
      );
      await request(app)
        .post("/probe")
        .send({
          adapterConfig: { model: "default" },
          testCredentials: credentials,
        });
      const output = chunks.join("");
      expect(output).not.toContain("canary-");
      expect(JSON.parse(output.trim()).reqBody).toEqual({
        adapterConfig: { model: "default" },
        testCredentials: "[REDACTED]",
      });
    },
  );

  it("redacts a credentialValues envelope at the serialization boundary", async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream);

    // No recursive redactor runs here on purpose: this exercises the path list
    // as the backstop it is documented to be. fast-redact's censor is
    // "[Redacted]" (pino's default), not redactSensitive's "[REDACTED]", so
    // assert the secret is gone rather than pinning the marker.
    logger.error(
      {
        errorContext: { name: "Error", message: "OAuth authorization expired." },
        reqBody: {
          galleryKey: "github",
          name: "GitHub",
          credentialValues: { "credentials.authorization": "github_pat_canary" },
        },
        reqParams: {},
      },
      "POST /api/companies/company-1/tools/apps/connect 502 — OAuth authorization expired.",
    );
    await new Promise((resolve) => setImmediate(resolve));

    const output = chunks.join("");
    expect(output).not.toContain("github_pat_canary");
    expect(output).toContain('"galleryKey":"github"');
  });
});
