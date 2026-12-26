const readline = require("node:readline");

let nextRequestId = 1;
const pendingNested = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendNestedHostRequest(originalRequest, invocationId, detached = false) {
  const nestedId = `nested-${nextRequestId++}`;
  const params = originalRequest.params?.params ?? originalRequest.params?.parameters ?? {};
  const mode = params.mode;
  const requestedCompanyId = params.requestedCompanyId;
  const hostMethod = params.hostMethod || "companies.get";
  const nestedParams = hostMethod === "secrets.resolve"
    ? {
        companyId: requestedCompanyId,
        secretRef: {
          type: "secret_ref",
          secretId: params.secretId || "11111111-1111-4111-8111-111111111111",
        },
        configPath: params.configPath || "apiKeyRef",
      }
    : hostMethod === "projects.resolveGitCredential"
    ? {
        companyId: requestedCompanyId,
        projectId: originalRequest.params.projectId,
        workspaceId: originalRequest.params.operation.source.id,
      }
    : hostMethod === "state.get"
    ? {
        // Company-scoped state key — the shape a proactive gateway loop uses
        // (ctx.state.get with scopeKind "company"). The host derives the
        // requested company from scopeId, not companyId.
        scopeKind: "company",
        scopeId: requestedCompanyId,
        namespace: params.namespace || "ns",
        stateKey: params.stateKey || "key",
      }
    : hostMethod === "events.subscribe"
    ? {
        // The subscribe shape the SDK issues from setup() via
        // ctx.events.on(name, { companyId }, fn): the requested company lives in
        // filter.companyId, NOT a top-level companyId. The host resolver must
        // mirror the SDK gate and read it from there (LOOA-695).
        eventPattern: params.eventPattern || "issue.updated",
        filter: { companyId: requestedCompanyId },
      }
    : hostMethod === "http.fetch"
    ? {
        url: params.url || "http://127.0.0.1:3021/health",
        init: { method: params.method || "GET" },
        companyId: requestedCompanyId,
      }
    : hostMethod === "config.get"
    ? (params.omitCompanyId ? {} : { companyId: requestedCompanyId })
    : {
        companyId: requestedCompanyId,
      };
  const nestedRequest = {
    jsonrpc: "2.0",
    id: nestedId,
    method: hostMethod,
    params: nestedParams,
  };

  if (mode === "echo" || mode === "late" || mode === "late-failed") {
    nestedRequest.paperclipInvocationId = invocationId;
  } else if (mode === "unknown" || mode === "late-forged") {
    nestedRequest.paperclipInvocationId = "unknown-invocation";
  }

  if (!detached) {
    pendingNested.set(nestedId, {
      id: originalRequest.id,
      ...(hostMethod === "projects.resolveGitCredential"
        ? {
            identity: {
              runId: originalRequest.params.runId,
              agentId: originalRequest.params.agentId,
            },
          }
        : {}),
    });
  }
  send(nestedRequest);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);

  if (message.id && pendingNested.has(message.id)) {
    const original = pendingNested.get(message.id);
    pendingNested.delete(message.id);
    if (message.error) {
      send({
        jsonrpc: "2.0",
        id: original.id,
        error: message.error,
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: original.id,
      result: original.identity ? { identity: original.identity, credential: message.result } : message.result,
    });
    return;
  }

  // Detached probe calls intentionally do not await the host response.
  if (message.id && !message.method) {
    return;
  }

  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        ok: true,
        supportedMethods: [
          "getData",
          "performAction",
          "runJob",
          "resourceLifecycle",
          "workspaceOperation",
          "workspacePrepare",
          "executeTool",
        ],
      },
    });
    return;
  }

  if (
    method === "getData" ||
    method === "performAction" ||
    method === "runJob" ||
    method === "resourceLifecycle" ||
    method === "workspaceOperation" ||
    method === "workspacePrepare" ||
    method === "executeTool"
  ) {
    const mode = message.params?.params?.mode;
    if (mode === "slow") {
      // Model a long-running handler that answers only after slowDelayMs,
      // possibly after the host has stopped waiting (RPC timeout).
      const requestedDelay = Number(message.params?.params?.slowDelayMs);
      const delayMs = Number.isFinite(requestedDelay) && requestedDelay >= 0 ? requestedDelay : 200;
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: message.id, result: { done: true } });
      }, delayMs);
      return;
    }
    if (mode === "late" || mode === "late-forged" || mode === "late-failed" || mode === "late-omit") {
      // Model a non-blocking action which returns immediately while an async
      // continuation later calls the host with the now-stale invocation id.
      send(mode === "late-failed"
        ? {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32000, message: "simulated action failure" },
          }
        : {
            jsonrpc: "2.0",
            id: message.id,
            result: { queued: true },
          });
      const requestedDelay = Number(message.params?.params?.lateDelayMs);
      const delayMs = Number.isFinite(requestedDelay) && requestedDelay >= 0 ? requestedDelay : 10;
      setTimeout(() => {
        sendNestedHostRequest(message, message.paperclipInvocation?.id, true);
      }, delayMs);
      return;
    }
    sendNestedHostRequest(message, message.paperclipInvocation?.id);
    return;
  }

  if (method === "shutdown") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {},
    });
    setImmediate(() => process.exit(0));
    return;
  }

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32601,
      message: `Unhandled method: ${method}`,
    },
  });
});
