import { describe, expect, it } from "vitest";
import {
  connectToolAppSchema,
  connectionTokenRequestSchema,
  createToolMcpGatewayTokenSchema,
  createToolConnectionSchema,
  createToolProfileSchema,
  createToolProfileEntryForProfileSchema,
  createToolMcpGatewaySchema,
  createToolPolicySchema,
  putToolConnectionInstallsSchema,
  reviewToolConnectionCatalogSchema,
  startConnectionAuthorizationSchema,
  startToolOAuthSchema,
  toolCredentialSecretRefSchema,
  toolRedactedValueSummarySchema,
  toolTransportConfigSchema,
  updateToolConnectionSchema,
  updateToolProfileSchema,
  updateToolProfileWithEntriesSchema,
  updateToolProfileEntrySchema,
  updateToolMcpGatewaySchema,
  updateToolPolicySchema,
} from "./tool-access.js";

describe("tool access validators", () => {
  it.each([
    ["connection", updateToolConnectionSchema, { enabled: false }],
    ["profile", updateToolProfileSchema, { name: "Renamed" }],
    ["profile with entries", updateToolProfileWithEntriesSchema, { name: "Renamed" }],
    ["profile entry", updateToolProfileEntrySchema, { toolName: "read_notes" }],
    ["gateway", updateToolMcpGatewaySchema, { name: "Renamed" }],
    ["policy", updateToolPolicySchema, { name: "Renamed" }],
  ] as const)("preserves omitted %s PATCH fields and rejects an empty PATCH", (_name, schema, input) => {
    // Creation defaults must not clear credentials/config, activate a disabled
    // policy/profile, broaden selectors, or turn an exclusion into an inclusion.
    expect(schema.parse(input)).toEqual(input);
    expect(schema.safeParse({}).success).toBe(false);
  });

  it("still permits an explicit credential-reference clear in a connection PATCH", () => {
    expect(updateToolConnectionSchema.parse({ credentialSecretRefs: [] })).toEqual({ credentialSecretRefs: [] });
  });

  it.each([
    // Sync 2026-12-24: upstream gives transportConfig no creation default (the service stores
    // config there when omitted); the remaining defaults are unchanged. See the next test.
    [createToolConnectionSchema, { name: "Connection" }, {
      authKind: "none", ownership: "customer", connectionKind: "managed",
      credentialSecretRefs: [],
    }],
    [createToolProfileSchema, { profileKey: "test", name: "Profile" }, {
      status: "active", defaultAction: "deny",
    }],
    [createToolProfileEntryForProfileSchema, { selectorType: "tool_name", toolName: "read_notes" }, {
      effect: "include",
    }],
    [createToolMcpGatewaySchema, { name: "Gateway", profileId: "11111111-1111-4111-8111-111111111111" }, {
      defaultProfileMode: "gateway_only", contextScopeType: "none",
    }],
    [createToolPolicySchema, { name: "Policy", policyType: "block" }, {
      enabled: true, priority: 100, selectors: {},
    }],
  ] as const)("retains creation defaults %#", (schema, input, defaults) => {
    expect(schema.parse(input)).toMatchObject(defaults);
  });

  it("leaves transportConfig unset on create so the service can store config there", () => {
    expect(createToolConnectionSchema.parse({ name: "Connection" }).transportConfig).toBeUndefined();
  });

  it("accepts only nonempty reviewed Workspace service groups", () => {
    expect(startToolOAuthSchema.parse({ workspaceServices: { gmail: "read", drive: "write" } }).workspaceServices).toEqual({ gmail: "read", drive: "write" });
    for (const workspaceServices of [{}, { chat: "read" }, { people: "read" }, { gmail: "admin" }]) {
      expect(startToolOAuthSchema.safeParse({ workspaceServices }).success).toBe(false);
      expect(connectToolAppSchema.safeParse({ galleryKey: "google-workspace", workspaceServices }).success).toBe(false);
    }
  });
  it("treats a gateway token owner note as optional", () => {
    const parsed = createToolMcpGatewayTokenSchema.parse({
      name: "cursor-client",
      clientLabel: "cursor-client",
      expiresAt: "2026-12-01T00:00:00.000Z",
    });

    expect(parsed.ownerNote).toBe("");
  });

  it("defaults connection token subjects to app", () => {
    expect(connectionTokenRequestSchema.parse({})).toEqual({ subject: { type: "app" } });
  });

  it("accepts user subjects, grant selection, and authorization input", () => {
    const request = connectionTokenRequestSchema.parse({
      subject: { type: "user", userId: "user-123" },
      grantId: "11111111-1111-4111-8111-111111111111",
    });
    expect(request.subject).toEqual({ type: "user", userId: "user-123" });
    expect(startConnectionAuthorizationSchema.parse({ subjectUserId: "user-123", scopes: ["read"] })).toEqual({
      subjectUserId: "user-123",
      scopes: ["read"],
    });
  });

  it("accepts multi-key credential annotations", () => {
    const parsed = toolCredentialSecretRefSchema.parse({
      secretId: "11111111-1111-4111-8111-111111111111",
      configPath: "credentials.apiKey",
      keyScope: "production",
      expiresAt: "2027-01-01T00:00:00Z",
    });
    expect(parsed.keyScope).toBe("production");
  });
  it("rejects raw credential-looking fields in transport config", () => {
    const parsed = toolTransportConfigSchema.safeParse({
      url: "https://example.test/mcp",
      headers: {
        Authorization: "Bearer raw-token",
      },
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toContain("credentialSecretRefs");
    }
  });

  it("keeps app method configuration separate from secrets", () => {
    expect(connectToolAppSchema.safeParse({
      galleryKey: "posthog",
      connectionMethodKey: "mcp-api-key",
      configValues: { projectId: "12345", readOnly: true, features: "insights" },
    }).success).toBe(true);
    expect(connectToolAppSchema.safeParse({
      galleryKey: "posthog",
      configValues: { projectId: "12345", apiKey: "phx_raw" },
    }).success).toBe(false);
  });

  it("accepts only UUID connection request links during app setup", () => {
    expect(connectToolAppSchema.safeParse({
      galleryKey: "posthog",
      interactionId: "11111111-1111-4111-8111-111111111111",
    }).success).toBe(true);
    expect(connectToolAppSchema.safeParse({
      galleryKey: "posthog",
      interactionId: "not-an-interaction",
    }).success).toBe(false);
  });

  it("accepts a curated provider-generated URL while still requiring a source", () => {
    expect(connectToolAppSchema.safeParse({
      galleryKey: "zapier",
      connectionMethodKey: "generated-url",
      link: "https://mcp.zapier.com/api/v1/connect?token=secret-token",
    }).success).toBe(true);
    expect(connectToolAppSchema.safeParse({}).success).toBe(false);
  });

  // PAP-17087: the guided generic flow and paste-config both reach the connect
  // endpoint, so unsafe header names/values are rejected once at this boundary.
  it("accepts generic advanced-authentication input for a pasted URL", () => {
    const parsed = connectToolAppSchema.safeParse({
      link: "https://mcp.example.test/mcp",
      authMode: "custom_headers",
      credentialValues: {
        "headers.X-Api-Key": "phx_abc123",
        "headers.X-PostHog-Project-Id": "12345",
      },
    });
    expect(parsed.success).toBe(true);

    const manualClient = connectToolAppSchema.safeParse({
      link: "https://mcp.example.test/mcp",
      authMode: "oauth",
      oauthClient: { clientId: "client-abc", clientSecret: "shhh" },
    });
    expect(manualClient.success).toBe(true);

    expect(connectToolAppSchema.safeParse({
      galleryKey: "asana",
      oauthClient: { clientId: "customer-client", clientSecret: "customer-secret" },
    }).success).toBe(true);
  });

  it("rejects header credentials Paperclip refuses to send", () => {
    for (const configPath of ["headers.Host", "headers.Cookie", "headers.Transfer-Encoding", "headers.Sec-Fetch-Mode"]) {
      const parsed = connectToolAppSchema.safeParse({
        link: "https://mcp.example.test/mcp",
        credentialValues: { [configPath]: "value" },
      });
      expect(parsed.success, configPath).toBe(false);
    }
  });

  it("rejects header names and values that could split the outbound request", () => {
    const badName = connectToolAppSchema.safeParse({
      link: "https://mcp.example.test/mcp",
      credentialValues: { "headers.X-Bad\r\nX-Injected": "value" },
    });
    expect(badName.success).toBe(false);

    const badValue = connectToolAppSchema.safeParse({
      link: "https://mcp.example.test/mcp",
      credentialValues: { "headers.X-Api-Key": "abc\r\nX-Injected: 1" },
    });
    expect(badValue.success).toBe(false);
    if (!badValue.success) {
      // The message names the header but must never echo the rejected value.
      const message = badValue.error.issues[0]?.message ?? "";
      expect(message).toContain("X-Api-Key");
      expect(message).not.toContain("X-Injected");
    }
  });

  it("keeps generic auth-mode selection off curated apps while allowing owned OAuth clients", () => {
    expect(connectToolAppSchema.safeParse({
      galleryKey: "posthog",
      authMode: "bearer",
    }).success).toBe(false);
    expect(connectToolAppSchema.safeParse({
      galleryKey: "posthog",
      oauthClient: { clientId: "client-abc" },
    }).success).toBe(true);
  });

  it("allows curated and generic link setup to resume an exact draft", () => {
    const resumeConnectionId = "11111111-1111-4111-8111-111111111111";
    expect(connectToolAppSchema.safeParse({
      galleryKey: "notion",
      resumeConnectionId,
    }).success).toBe(true);
    expect(connectToolAppSchema.safeParse({
      link: "https://mcp.example.test/mcp",
      resumeConnectionId,
    }).success).toBe(true);
    expect(connectToolAppSchema.safeParse({
      resumeConnectionId,
    }).success).toBe(false);
  });

  it("accepts secret references for connection credentials", () => {
    const parsed = createToolConnectionSchema.safeParse({
      applicationId: "11111111-1111-4111-8111-111111111111",
      name: "GitHub fixture",
      connectionKind: "managed",
      transportConfig: { url: "https://example.test/mcp" },
      credentialSecretRefs: [
        {
          secretId: "22222222-2222-4222-8222-222222222222",
          configPath: "headers.Authorization",
          versionSelector: "latest",
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("accepts non-secret gallery header policy and rejects nested raw credentials", () => {
    expect(connectToolAppSchema.safeParse({
      galleryKey: "github",
      configValues: {
        headerPolicy: {
          staticHeaders: [
            { name: "X-MCP-Toolsets", value: "repos,projects" },
            { name: "X-MCP-Readonly", value: "true" },
          ],
        },
      },
    }).success).toBe(true);

    const parsed = connectToolAppSchema.safeParse({
      galleryKey: "github",
      configValues: {
        nested: {
          apiKey: "raw-secret",
        },
      },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toContain("credentialSecretRefs");
    }
  });

  it.each([
    {
      label: "array-form Authorization static header",
      configValues: {
        headerPolicy: {
          staticHeaders: [{ name: "Authorization", value: "Bearer must-not-persist" }],
        },
      },
    },
    {
      label: "object-form API key static header",
      configValues: {
        headerPolicy: {
          staticHeaders: { "X-Api-Key": "must-not-persist" },
        },
      },
    },
    {
      label: "array-form credential static header",
      configValues: {
        headerPolicy: {
          staticHeaders: [{ name: "X-Credential", value: "must-not-persist" }],
        },
      },
    },
    {
      label: "object-form password static header",
      configValues: {
        headerPolicy: {
          staticHeaders: { "X-Password": "must-not-persist" },
        },
      },
    },
    {
      label: "array-form JWT static header",
      configValues: {
        headerPolicy: {
          staticHeaders: [{ name: "X-JWT", value: "must-not-persist" }],
        },
      },
    },
    {
      label: "object-form bearer static header",
      configValues: {
        headerPolicy: {
          staticHeaders: { "X-Bearer": "must-not-persist" },
        },
      },
    },
    {
      label: "array-form access-key static header",
      configValues: {
        headerPolicy: {
          staticHeaders: [{ name: "X-Access-Key-Id", value: "must-not-persist" }],
        },
      },
    },
    {
      label: "object-form private-key static header",
      configValues: {
        headerPolicy: {
          staticHeaders: { "X-Private-Key": "must-not-persist" },
        },
      },
    },
    {
      label: "unsupported header policy version",
      configValues: {
        headerPolicy: {
          version: 2,
          staticHeaders: [{ name: "X-MCP-Readonly", value: "true" }],
        },
      },
    },
  ])("rejects $label before app configuration can be persisted", ({ configValues }) => {
    const parsed = connectToolAppSchema.safeParse({
      galleryKey: "github",
      configValues,
    });

    expect(parsed.success).toBe(false);
  });

  it.each([
    {
      label: "array-form bearer value under a benign name",
      staticHeaders: [
        { name: "X-MCP-Metadata", value: "Bearer must-not-persist" },
      ],
    },
    {
      label: "object-form provider token under a benign name",
      staticHeaders: {
        "X-MCP-Metadata": "ghp_1234567890abcdefghijklmnopqrst",
      },
    },
    {
      label: "array-form whitespace-padded bearer value",
      staticHeaders: [
        { name: "X-MCP-Metadata", value: " \tBearer must-not-persist\t " },
      ],
    },
    {
      label: "object-form NUL-bearing value",
      staticHeaders: {
        "X-MCP-Metadata": "must-not-persist\u0000hidden",
      },
    },
    {
      label: "array-form non-ByteString value",
      staticHeaders: [
        { name: "X-MCP-Metadata", value: "must-not-persist-😃" },
      ],
    },
  ])("rejects $label", ({ staticHeaders }) => {
    const parsed = connectToolAppSchema.safeParse({
      galleryKey: "github",
      configValues: {
        headerPolicy: {
          staticHeaders,
        },
      },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(JSON.stringify(parsed.error.issues)).not.toContain(
        "must-not-persist",
      );
      expect(JSON.stringify(parsed.error.issues)).not.toContain(
        "ghp_1234567890abcdefghijklmnopqrst",
      );
    }
  });

  it("keeps invocation payload summaries redacted and bounded", () => {
    const parsed = toolRedactedValueSummarySchema.parse({
      summary: "Redacted arguments: 2 fields omitted.",
      sha256: "a".repeat(64),
      redactedFields: ["headers.Authorization", "body.token"],
    });

    expect(parsed.redactedFields).toEqual(["headers.Authorization", "body.token"]);
  });

  it("defaults omitted install access mode at the service boundary while accepting both explicit modes", () => {
    expect(putToolConnectionInstallsSchema.parse({ installs: [] })).toEqual({
      installs: [],
    });
    expect(putToolConnectionInstallsSchema.parse({
      accessMode: "reachability_only",
      installs: [],
    }).accessMode).toBe("reachability_only");
    expect(putToolConnectionInstallsSchema.parse({
      accessMode: "extend_connection_access",
      installs: [],
    }).accessMode).toBe("extend_connection_access");
  });

  it("accepts strict compare-and-set catalog review decisions", () => {
    const parsed = reviewToolConnectionCatalogSchema.parse({
      decisions: [{
        catalogEntryId: "11111111-1111-4111-8111-111111111111",
        decision: "activate",
        expectedVersionHash: "a".repeat(64),
        expectedSchemaHash: "b".repeat(64),
      }],
    });
    expect(parsed.decisions).toHaveLength(1);
  });

  it.each([
    {
      label: "duplicate entry",
      body: {
        decisions: [
          {
            catalogEntryId: "11111111-1111-4111-8111-111111111111",
            decision: "activate",
            expectedVersionHash: "a".repeat(64),
            expectedSchemaHash: "b".repeat(64),
          },
          {
            catalogEntryId: "11111111-1111-4111-8111-111111111111",
            decision: "keep_quarantined",
            expectedVersionHash: "a".repeat(64),
            expectedSchemaHash: "b".repeat(64),
          },
        ],
      },
    },
    {
      label: "prefixed digest",
      body: {
        decisions: [{
          catalogEntryId: "11111111-1111-4111-8111-111111111111",
          decision: "activate",
          expectedVersionHash: `sha256:${"a".repeat(64)}`,
          expectedSchemaHash: "b".repeat(64),
        }],
      },
    },
    {
      label: "unknown field",
      body: {
        decisions: [{
          catalogEntryId: "11111111-1111-4111-8111-111111111111",
          decision: "activate",
          expectedVersionHash: "a".repeat(64),
          expectedSchemaHash: "b".repeat(64),
          unexpected: true,
        }],
      },
    },
  ])("rejects catalog review $label", ({ body }) => {
    expect(reviewToolConnectionCatalogSchema.safeParse(body).success).toBe(false);
  });
});
