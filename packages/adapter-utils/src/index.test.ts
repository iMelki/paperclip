import { describe, expect, expectTypeOf, it } from "vitest";
import type { AdapterModelContext } from "./index.js";
import type { AdapterModelContext as DeclaredAdapterModelContext } from "./types.js";

describe("adapter-utils entry point", () => {
  // The type assertion is checked by the package typecheck.
  it("exports the model listing scope type", () => {
    const context: AdapterModelContext = { companyId: "company-1" };

    expect(context.companyId).toBe("company-1");
    expectTypeOf<AdapterModelContext>().toEqualTypeOf<DeclaredAdapterModelContext>();
  });
});
