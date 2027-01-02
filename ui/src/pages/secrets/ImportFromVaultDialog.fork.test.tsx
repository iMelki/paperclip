// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CompanySecretProviderConfig } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportFromVaultDialog } from "./ImportFromVaultDialog";

const remoteImportPreview = vi.hoisted(() => vi.fn());
vi.mock("../../api/secrets", () => ({ secretsApi: { remoteImportPreview, remoteImport: vi.fn() } }));
vi.mock("../../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));

const vault = {
  id: "vault-1",
  companyId: "company-1",
  provider: "aws_secrets_manager",
  displayName: "Team vault",
  status: "ready",
  isDefault: true,
} as unknown as CompanySecretProviderConfig;

describe("ImportFromVaultDialog discard question", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onOpenChange = vi.fn();

  beforeEach(async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    onOpenChange.mockReset();
    remoteImportPreview.mockResolvedValue({
      providerConfigId: "vault-1",
      provider: "aws_secrets_manager",
      nextToken: null,
      candidates: [{
        externalRef: "ref-1", remoteName: "team/api-key", name: "API key", key: "API_KEY",
        providerVersionRef: null, providerMetadata: null, status: "ready", importable: true, conflicts: [],
      }],
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ImportFromVaultDialog
          open
          onOpenChange={onOpenChange}
          companyId="company-1"
          providerConfigs={[vault]}
          existingSecrets={[]}
        />
      </QueryClientProvider>,
    ));
    await vi.waitFor(() => expect(candidate()).toBeTruthy());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const candidate = () => document.querySelector<HTMLElement>('[role="checkbox"][aria-label="team/api-key"]');
  const cancel = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Cancel")!;

  it("closes without a question when nothing is selected", async () => {
    const confirm = vi.spyOn(window, "confirm");
    await act(async () => cancel().click());
    expect(confirm).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("stays open until the selected imports are discarded", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await act(async () => candidate()!.click());
    await act(async () => cancel().click());
    expect(confirm).toHaveBeenCalledWith("Discard 1 pending import?");
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => cancel().click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
