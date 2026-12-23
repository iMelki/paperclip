import { describe, expect, expectTypeOf, it } from "vitest";
import type { AdapterModel, AdapterModelContext, ServerAdapterModule } from "./types.js";

describe("adapter model listing contract", () => {
  // The type assertions are checked by the package typecheck.
  it("passes an optional company scope to model listing and refresh", async () => {
    const seen: Array<string | undefined> = [];
    const list = async (context?: AdapterModelContext): Promise<AdapterModel[]> => {
      seen.push(context?.companyId);
      return [];
    };
    const adapter: Pick<ServerAdapterModule, "listModels" | "refreshModels"> = {
      listModels: list,
      refreshModels: list,
    };

    await adapter.listModels?.({ companyId: "company-1" });
    await adapter.refreshModels?.();

    expect(seen).toEqual(["company-1", undefined]);
    expectTypeOf<Parameters<NonNullable<ServerAdapterModule["listModels"]>>>()
      .toEqualTypeOf<[context?: AdapterModelContext]>();
    expectTypeOf<Parameters<NonNullable<ServerAdapterModule["refreshModels"]>>>()
      .toEqualTypeOf<[context?: AdapterModelContext]>();
  });
});
