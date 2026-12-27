// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConnectableAppDefinition } from "@paperclipai/shared";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import { toolsApi } from "@/api/tools";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { BreadcrumbProvider } from "@/context/BreadcrumbContext";
import { ToastProvider } from "@/context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Browse } from "./Browse";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "APP" },
  }),
}));

vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => ({ managed: true }),
}));

vi.mock("@/hooks/useChatConnectorsEnabled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatConnectorsEnabled")>();
  return { ...actual, useChatConnectorsEnabled: () => ({ enabled: true }) };
});

vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({ enabled: () => true }),
}));

vi.mock("@/api/companies-query", () => ({
  useAccountIdentity: () => ({ userId: "user-1", settled: true }),
}));

vi.mock("./AssistantConnection", () => ({
  AssistantConnectionTile: () => null,
  useAssistantConnections: () => ({ loaded: true, rows: [] }),
}));

vi.mock("@/hooks/useTailscaleConnections", () => ({
  useTailscaleConnections: () => ({ canManage: false, data: [] }),
}));

vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: vi.fn(),
    listApplications: vi.fn(),
    listConnections: vi.fn(),
    listAggregatorApps: vi.fn(),
    syncAggregatorApps: vi.fn(),
  },
}));

vi.mock("@/api/chatEndpoints", () => ({
  chatEndpointsApi: { list: vi.fn() },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/access", () => ({
  accessApi: { listUserDirectory: vi.fn(async () => ({ users: [] })) },
}));

vi.mock("@/api/mcpSkills", () => ({
  mcpSkillsApi: { list: vi.fn(async () => []) },
}));

vi.mock("@/api/companySkills", () => ({
  companySkillsApi: {
    catalogList: vi.fn(async () => []),
    list: vi.fn(async () => []),
    installCatalog: vi.fn(),
  },
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(toolsApi.listGallery).mockResolvedValue({
    apps: [getConnectableAppDefinition("slack")!, getConnectableAppDefinition("github")!],
  } as never);
  vi.mocked(toolsApi.listApplications).mockResolvedValue({ applications: [] } as never);
  vi.mocked(toolsApi.listConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(toolsApi.listAggregatorApps).mockResolvedValue({
    provider: "composio",
    apps: [],
    discovery: { availability: "available", message: null },
    sync: {
      status: "ready",
      coverage: "supported_catalog",
      checked: 10,
      total: 10,
      failed: 0,
      lastCompletedAt: new Date().toISOString(),
      error: null,
    },
  } as AggregatorAppsResponse);
  vi.mocked(toolsApi.syncAggregatorApps).mockResolvedValue({
    provider: "composio",
    apps: [],
    discovery: { availability: "available", message: null },
    sync: {
      status: "ready",
      coverage: "supported_catalog",
      checked: 10,
      total: 10,
      failed: 0,
      lastCompletedAt: new Date().toISOString(),
      error: null,
    },
  } as AggregatorAppsResponse);
  vi.mocked(chatEndpointsApi.list).mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
  vi.resetAllMocks();
});

function ConnectLocation() {
  const { pathname, search } = useLocation();
  return <output data-testid="connect-location">{pathname}{search}</output>;
}

async function renderBrowse(url: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  window.history.replaceState({}, "", url);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <BreadcrumbProvider>
            <TooltipProvider>
              <BrowserRouter>
                <Routes>
                  <Route path="/:companyPrefix/apps" element={<Browse />} />
                  <Route path="/:companyPrefix/apps/connect" element={<ConnectLocation />} />
                  <Route path="/:companyPrefix/apps/plugin/:pluginKey" element={<Browse />} />
                </Routes>
              </BrowserRouter>
            </TooltipProvider>
          </BreadcrumbProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  });
  return client;
}

describe("Browse GitHub entry (fork)", () => {
  it("offers GitHub and opens the customer GitHub OAuth App setup", async () => {
    await renderBrowse("/APP/apps/plugin/github");
    let connect: HTMLElement | undefined;
    await vi.waitFor(() => {
      connect = Array.from(document.body.querySelectorAll<HTMLElement>('a[href*="source=github"], button'))
        .find((element) => /^(connect|add|install)\b/i.test(element.textContent?.trim() ?? ""));
      expect(connect).toBeDefined();
    });
    await act(async () => { connect!.click(); });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="connect-location"]')?.textContent).toBe("/APP/apps/connect?source=github");
    });
  });
});
