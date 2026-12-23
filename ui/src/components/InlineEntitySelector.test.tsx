// @vitest-environment jsdom

import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineEntitySelector } from "./InlineEntitySelector";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

describe("InlineEntitySelector", () => {
  let container: HTMLDivElement;
  let originalMatchMedia: typeof window.matchMedia;

  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    container.remove();
    document.body.innerHTML = "";
  });

  it("keeps handled search navigation keys inside the popover", async () => {
    const root = createRoot(container);
    const onChange = vi.fn();
    const documentKeyDown = vi.fn();
    document.addEventListener("keydown", documentKeyDown);

    act(() => {
      root.render(
        <InlineEntitySelector
          value=""
          options={[
            { id: "agent:agent-1", label: "CodexCoder" },
            { id: "agent:agent-2", label: "DesignBot" },
          ]}
          placeholder="Responsible"
          noneLabel="No responsible"
          searchPlaceholder="Search responsible..."
          emptyMessage="No responsible found."
          onChange={onChange}
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const searchInput = document.querySelector('input[placeholder="Search responsible..."]') as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    searchInput?.focus();

    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      searchInput?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
    });

    expect(documentKeyDown).not.toHaveBeenCalled();

    await act(async () => {
      searchInput?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    });

    expect(documentKeyDown).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith("agent:agent-1");

    document.removeEventListener("keydown", documentKeyDown);
    act(() => {
      root.unmount();
    });
  });

  it("focuses the search input when opened on coarse pointers", async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const root = createRoot(container);

    act(() => {
      root.render(
        <InlineEntitySelector
          value=""
          options={[
            { id: "agent:agent-1", label: "CodexCoder" },
            { id: "agent:agent-2", label: "DesignBot" },
          ]}
          placeholder="Responsible"
          noneLabel="No responsible"
          searchPlaceholder="Search responsible..."
          emptyMessage="No responsible found."
          onChange={vi.fn()}
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const searchInput = document.querySelector('input[placeholder="Search responsible..."]') as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    act(() => {
      root.unmount();
    });
  });

  it("does not open the popover when disabled", async () => {
    const root = createRoot(container);
    const onChange = vi.fn();

    act(() => {
      root.render(
        <InlineEntitySelector
          value=""
          options={[{ id: "agent:agent-1", label: "CodexCoder" }]}
          placeholder="Responsible"
          noneLabel="No responsible"
          searchPlaceholder="Search responsible..."
          emptyMessage="No responsible found."
          onChange={onChange}
          disabled
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.disabled).toBe(true);

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(document.querySelector('input[placeholder="Search responsible..."]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("filters options as the user types in the search box", async () => {
    const root = createRoot(container);
    const onChange = vi.fn();

    act(() => {
      root.render(
        <InlineEntitySelector
          value=""
          options={[
            { id: "agent:agent-1", label: "CodexCoder" },
            { id: "agent:agent-2", label: "DesignBot" },
          ]}
          placeholder="Responsible"
          noneLabel="No responsible"
          searchPlaceholder="Search responsible..."
          emptyMessage="No responsible found."
          onChange={onChange}
        />,
      );
    });

    const trigger = container.querySelector("button") as HTMLButtonElement | null;
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const searchInput = document.querySelector('input[placeholder="Search responsible..."]') as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();

    const nativeInputValue = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeInputValue?.call(searchInput, "design");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const optionLabels = Array.from(document.querySelectorAll("[role='dialog'] button, .max-h-56 button")).map(
      (el) => el.textContent ?? "",
    );
    const joined = optionLabels.join("|");
    expect(joined).toContain("DesignBot");
    expect(joined).not.toContain("CodexCoder");

    act(() => {
      root.unmount();
    });
  });

  async function openAndType(props: {
    creatable?: boolean;
    value?: string;
    typed?: string;
    optionIds?: string[];
    options?: Array<{ id: string; label: string }>;
    onChange: (id: string) => void;
  }) {
    const root = createRoot(container);
    act(() => {
      root.render(
        <InlineEntitySelector
          value={props.value ?? ""}
          creatable={props.creatable}
          options={props.options ?? (props.optionIds ?? ["model-one"]).map((id) => ({ id, label: id }))}
          placeholder="Default model"
          noneLabel="Default model"
          searchPlaceholder="Search models..."
          emptyMessage="No models found."
          onChange={props.onChange}
        />,
      );
    });
    const trigger = container.querySelector("button") as HTMLButtonElement;
    act(() => {
      trigger.focus();
    });
    const input = document.querySelector('input[placeholder="Search models..."]') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, props.typed ?? "typed-model-x");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return { root, trigger, input };
  }

  it("chooses a typed value with Enter when creatable", async () => {
    const onChange = vi.fn();
    const { root, input } = await openAndType({ creatable: true, onChange });

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith("typed-model-x");
    act(() => root.unmount());
  });

  it("shows a typed value that is not in the options when creatable", async () => {
    const { root, trigger } = await openAndType({ creatable: true, value: "saved-typed-model", onChange: vi.fn() });

    expect(trigger.textContent).toContain("saved-typed-model");
    act(() => root.unmount());
  });

  it("does not offer a typed value unless creatable", async () => {
    const onChange = vi.fn();
    const { root } = await openAndType({ onChange });

    expect(document.body.textContent).toContain("No models found.");
    expect(document.body.textContent).not.toContain('Use "typed-model-x"');
    act(() => root.unmount());
  });

  it.each([
    ["a partial name stays as typed", "gpt-6", ["gpt-6.3-astra", "gpt-6-sol"], "gpt-6"],
    ["an exact name beats earlier partial matches", "gpt-5", ["gpt-5.4", "gpt-5.4-mini", "gpt-5"], "gpt-5"],
    ["an exact name ignores case", "GPT-5", ["gpt-5.4", "gpt-5"], "gpt-5"],
  ])("on Enter, %s", async (_label, typed, optionIds, expected) => {
    const onChange = vi.fn();
    const { root, input } = await openAndType({ creatable: true, typed, optionIds, onChange });

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith(expected);
    act(() => root.unmount());
  });

  // A chosen model whose name contains the typed text must not keep the highlight.
  it.each([
    ["Enter", "listed", ["claude-opus-5-5", "claude-opus-5"]],
    ["Tab", "listed", ["claude-opus-5-5", "claude-opus-5"]],
    ["Enter", "unlisted", ["claude-opus-5-5"]],
    ["Tab", "unlisted", ["claude-opus-5-5"]],
  ])("on %s, takes the typed %s name over the chosen model", async (key, _kind, optionIds) => {
    const onChange = vi.fn();
    const { root, input } = await openAndType({
      creatable: true,
      value: "claude-opus-5-5",
      typed: "claude-opus-5",
      optionIds,
      onChange,
    });

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith("claude-opus-5");
    act(() => root.unmount());
  });

  it("keeps the chosen option highlighted while searching unless creatable", async () => {
    const onChange = vi.fn();
    const { root, input } = await openAndType({
      value: "model-b",
      typed: "model",
      optionIds: ["model-a", "model-b"],
      onChange,
    });

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith("model-b");
    act(() => root.unmount());
  });

  it("finds a listed model by its id when creatable", async () => {
    const onChange = vi.fn();
    const { root } = await openAndType({
      creatable: true,
      typed: "claude-new-9",
      options: [{ id: "claude-new-9", label: "Claude New 9" }],
      onChange,
    });

    expect(document.body.textContent).toContain("Claude New 9");
    expect(document.body.textContent).not.toContain('Use "claude-new-9"');
    act(() => root.unmount());
  });
});
