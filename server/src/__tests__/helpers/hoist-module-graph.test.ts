import { describe, expect, it } from "vitest";
import { hoistModuleGraph } from "./hoist-module-graph.js";

describe("hoistModuleGraph", () => {
  const calls: string[] = [];
  const graph = hoistModuleGraph(
    () => {
      calls.push("mocks");
    },
    async () => {
      calls.push("graph");
      return { loaded: true };
    },
  );

  let readTooEarly: unknown;
  try {
    readTooEarly = graph.value;
  } catch (error) {
    readTooEarly = error;
  }

  it("refuses a read before the graph is loaded", () => {
    expect(readTooEarly).toBeInstanceOf(Error);
    expect((readTooEarly as Error).message).toMatch(/not loaded yet/);
  });

  it("registers the mocks first, then loads the graph once for every test", () => {
    const first = graph.value;
    expect(first).toEqual({ loaded: true });
    expect(graph.value).toBe(first);
    expect(calls).toEqual(["mocks", "graph"]);
  });

  it("does not load the graph again for a later test", () => {
    expect(graph.value).toEqual({ loaded: true });
    expect(calls).toEqual(["mocks", "graph"]);
  });
});
