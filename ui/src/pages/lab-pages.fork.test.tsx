// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/context/SidebarContext";
import { ThemeProvider } from "@/context/ThemeContext";
import { CrossIssueCollaborationUxLab } from "./CrossIssueCollaborationUxLab";
import { DesignGuide } from "./DesignGuide";
import { ResponsibleUserDenialUxLab } from "./ResponsibleUserDenialUxLab";

vi.mock("@/context/CompanyContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/context/CompanyContext")>()),
  useCompany: () => ({
    companies: [], selectedCompany: null, selectedCompanyId: null, setSelectedCompanyId: vi.fn(),
  }),
}));

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
})) as unknown as typeof window.matchMedia;

describe("pages that show samples of the interface", () => {
  it.each<[string, ReactElement]>([
    ["cross-issue collaboration", <CrossIssueCollaborationUxLab />],
    ["responsible user denial", <ResponsibleUserDenialUxLab />],
    ["design guide", <DesignGuide />],
  ])("renders the %s page", async (_name, page) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider><SidebarProvider><TooltipProvider>{page}</TooltipProvider></SidebarProvider></ThemeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    ));
    expect(container.querySelector("h1, h2")?.textContent?.trim()).toBeTruthy();
    await act(async () => root.unmount());
    container.remove();
  });
});
