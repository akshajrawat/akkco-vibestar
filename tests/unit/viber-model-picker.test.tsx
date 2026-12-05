// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";

import { Select } from "../../apps/desktop/components/ui/Select";
import { ViberModelPicker } from "../../apps/desktop/features/vibers/ViberModelPicker";
import { useProviders } from "../../apps/desktop/hooks/useWorkspace";
import { viberProfile } from "../helpers/viber-fixtures";
import type { DisabledModels, ProviderId } from "../../apps/core/domain";

vi.mock("../../apps/desktop/hooks/useWorkspace", () => ({
  useProviders: vi.fn(() => ({
    providers: [
      {
        provider: "codex",
        connected: true,
        models: [
          { id: "gpt-6.1-sol", label: "GPT-6.1-Sol", supportedEfforts: ["low", "xhigh"] },
          { id: "gpt-6-luna", label: "GPT-6-Luna", supportedEfforts: ["low", "high"] },
        ],
        efforts: ["low", "xhigh"],
      },
      {
        provider: "antigravity",
        connected: true,
        models: [
          {
            id: "gemini-3.8-flash-high",
            label: "Gemini 3.8 Flash (High)",
            supportedEfforts: ["high"],
            isDefault: true,
          },
          {
            id: "gemini-3.8-flash-medium",
            label: "Gemini 3.8 Flash (Medium)",
            supportedEfforts: ["medium"],
          },
          { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash Low", supportedEfforts: ["low"] },
          {
            id: "claude-sonnet-4-6",
            label: "Claude Sonnet 4.6 (Thinking)",
            supportedEfforts: ["default"],
          },
          { id: "oss-120b-medium", label: "OSS 120B (Medium)", supportedEfforts: ["medium"] },
        ],
        efforts: ["low", "medium", "high", "xhigh"],
      },
      {
        provider: "opencode",
        connected: true,
        models: [
          {
            id: "opencode-go/step-5",
            label: "OpenCode Go / Step 5",
            supportedEfforts: ["default"],
            isDefault: true,
          },
          {
            id: "opencode-go/deepseek-v4.1-flash",
            label: "OpenCode Go / DeepSeek V4.1 Flash 1017",
            supportedEfforts: ["low", "high", "max"],
          },
        ],
        efforts: ["low", "high", "max"],
      },
    ],
  })),
}));

afterEach(() => {
  cleanup();
  vi.mocked(useProviders).mockReset();
});

const Harness = ({
  change,
  disabledModels = {},
  disabledProviders = [],
  initial = {
    ...viberProfile.execution,
    provider: "codex",
    model: "gpt-6.1-sol",
    effort: "xhigh",
  },
}: {
  change: (execution: typeof viberProfile.execution) => void;
  disabledModels?: DisabledModels;
  disabledProviders?: ProviderId[];
  initial?: typeof viberProfile.execution;
}) => {
  const [execution, setExecution] = useState(initial);
  return (
    <ViberModelPicker
      execution={execution}
      providerPreferences={{
        disabled_models: disabledModels,
        disabled_providers: disabledProviders,
      }}
      change={(next) => {
        change(next);
        setExecution(next);
      }}
    />
  );
};

it("keeps model and reasoning edits in one open picker and saves the final configuration once on dismissal", () => {
  const change = vi.fn();
  render(<Harness change={change} />);
  const trigger = screen.getByRole("combobox", { name: "Model" });
  expect(trigger.textContent).toBe("6.1 Sol Extra High");
  fireEvent.click(trigger);
  expect(screen.queryByRole("option", { name: /default/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Antigravity" }));
  expect(screen.queryByRole("option", { name: "6 Luna" })).toBeNull();
  expect(screen.queryByRole("option", { name: /default/i })).toBeNull();
  expect(screen.getByText("Choose a model to set reasoning.")).toBeTruthy();
  expect(screen.getAllByRole("option", { name: "Gemini 3.8 Flash" })).toHaveLength(1);
  expect(screen.queryByRole("option", { name: /Flash.*(High|Medium|Low)/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: "Gemini 3.8 Flash" }));
  expect(screen.getByRole("listbox")).toBeTruthy();
  const reasoning = screen.getByRole("region", { name: "Reasoning effort" });

  expect(
    within(reasoning)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["Low", "Medium", "High"]);

  fireEvent.click(within(reasoning).getByRole("button", { name: "Medium" }));
  expect(trigger.textContent).toBe("Gemini 3.8 Flash Medium");
  expect(change).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Codex" }));
  const search = screen.getByRole("combobox", { name: "Search model" });
  fireEvent.change(search, { target: { value: "Sol" } });
  expect(screen.queryByRole("option", { name: "6 Luna" })).toBeNull();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByRole("listbox")).toBeTruthy();
  const high = within(reasoning).getByRole("button", { name: "Extra High" });
  fireEvent.click(high);
  expect(trigger.textContent).toBe("6.1 Sol Extra High");
  fireEvent.click(within(reasoning).getByRole("button", { name: "Low" }));
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  expect(change).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "low",
    }),
  );
});

it("loads models through the provider RPC and saves a concrete selection", async () => {
  const { useProviders: actualUseProviders } = await vi.importActual<
    typeof import("../../apps/desktop/hooks/useWorkspace")
  >("../../apps/desktop/hooks/useWorkspace");

  vi.mocked(useProviders).mockImplementation(actualUseProviders);

  const rpc = vi
    .fn(async () => [
      {
        provider: "codex",
        models: [{ id: "gpt-6.2-sol", isDefault: true, supportedEfforts: ["high"] }],
      },
    ])
    .mockResolvedValueOnce([{ provider: "codex", models: [] }]);

  const CatalogConsumer = () => {
    const { providers } = actualUseProviders();
    return (
      <output>{providers[0]?.models[0]?.id || (providers.length ? "Empty catalog" : "")}</output>
    );
  };

  vi.stubGlobal("vibestar", { rpc, subscribe: () => () => {} });
  try {
    const change = vi.fn();

    render(
      <>
        <CatalogConsumer />
        <Harness change={change} initial={{ ...viberProfile.execution, model: "" }} />
      </>,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    expect(trigger.textContent).toBe("Choose model");
    expect(trigger.querySelector(".lucide-chevron-down")).toBeNull();
    await screen.findByText("Empty catalog");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("providers.detect", {});
    fireEvent.click(trigger);

    const model = await screen.findByRole("option", { name: "6.2 Sol" });
    expect(screen.getByText("gpt-6.2-sol")).toBeTruthy();
    expect(model.getAttribute("aria-selected")).toBe("true");
    expect(trigger.textContent).toBe("6.2 Sol Low");
    fireEvent.click(model);
    fireEvent.click(trigger);

    expect(change).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: "gpt-6.2-sol", effort: "high" }),
    );

    expect(rpc.mock.calls).toEqual([
      ["providers.detect", {}],
      ["providers.detect", {}],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("maps grouped reasoning choices to discovered CLI IDs and supports models with automatic reasoning", () => {
  const change = vi.fn();

  render(
    <Harness
      change={change}
      initial={{
        ...viberProfile.execution,
        provider: "antigravity",
        model: "gemini-3.8-flash-high",
        effort: "high",
      }}
    />,
  );

  const trigger = screen.getByRole("combobox", { name: "Model" });
  expect(trigger.textContent).toBe("Gemini 3.8 Flash High");
  fireEvent.click(trigger);

  expect(
    screen.getByRole("option", { name: "Gemini 3.8 Flash" }).getAttribute("aria-selected"),
  ).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Low" }));
  fireEvent.pointerDown(document.body);

  expect(change).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "antigravity",
      model: "gemini-3.8-flash-low",
      effort: "low",
    }),
  );

  expect(trigger.textContent).toBe("Gemini 3.8 Flash Low");

  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "Claude Sonnet 4.6 (Thinking)" }));
  expect(screen.queryByRole("button", { name: "High" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Extra High" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Automatic" })).toBeNull();
  expect(screen.getByText("No adjustable reasoning.")).toBeTruthy();
  fireEvent.click(trigger);
  expect(trigger.textContent).toBe("Claude Sonnet 4.6 (Thinking)");

  expect(change).toHaveBeenLastCalledWith(
    expect.objectContaining({
      provider: "antigravity",
      model: "claude-sonnet-4-6",
      effort: "default",
    }),
  );

  expect(change).toHaveBeenCalledTimes(2);

  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "OSS 120B" }));

  expect(
    within(screen.getByRole("region", { name: "Reasoning effort" })).getAllByRole("button"),
  ).toHaveLength(1);

  fireEvent.keyDown(screen.getByRole("combobox", { name: "Search model" }), { key: "Escape" });

  expect(change).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: "oss-120b-medium", effort: "medium" }),
  );
});

it("does not save unchanged selections and keeps unknown stored models intact", () => {
  const change = vi.fn();

  render(
    <Harness change={change} initial={{ ...viberProfile.execution, model: "stored-model" }} />,
  );

  const trigger = screen.getByRole("combobox", { name: "Model" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "Stored Model" }));
  fireEvent.click(trigger);
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(trigger);

  fireEvent.blur(screen.getByRole("combobox", { name: "Search model" }), {
    relatedTarget: document.body,
  });

  expect(screen.queryByRole("listbox")).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it("resolves existing CLI defaults to a real model and stores its concrete reasoning variant", () => {
  const change = vi.fn();

  render(
    <Harness
      change={change}
      initial={{ ...viberProfile.execution, provider: "antigravity", model: "", effort: "high" }}
    />,
  );

  const trigger = screen.getByRole("combobox", { name: "Model" });
  expect(trigger.textContent).toBe("Gemini 3.8 Flash High");
  fireEvent.click(trigger);
  expect(screen.queryByRole("option", { name: /default/i })).toBeNull();

  expect(
    screen.getByRole("option", { name: "Gemini 3.8 Flash" }).getAttribute("aria-selected"),
  ).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Low" }));
  fireEvent.click(trigger);

  expect(change).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "antigravity",
      model: "gemini-3.8-flash-low",
      effort: "low",
    }),
  );
});

it.each([
  { effort: "high", label: "High" },
  { effort: "xhigh", label: "Extra High" },
])(
  "shows the saved Antigravity model with $label once while its catalog entry is unavailable",
  ({ effort, label }) => {
    vi.mocked(useProviders).mockReturnValue({
      providers: [],
      loading: true,
      error: "",
      refresh: vi.fn(),
    });

    const change = vi.fn();

    render(
      <Harness
        change={change}
        initial={{
          ...viberProfile.execution,
          provider: "antigravity",
          model: `gemini-3.8-flash-${effort}`,
          effort,
        }}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Model" }).textContent).toBe(
      `Gemini 3.8 Flash ${label}`,
    );

    expect(change).not.toHaveBeenCalled();
  },
);

it("selects an exact OpenCode Go model and reasoning effort", () => {
  const change = vi.fn();
  render(<Harness change={change} />);
  const trigger = screen.getByRole("combobox", { name: "Model" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "OpenCode" }));

  const model = screen.getByRole("option", { name: /DeepSeek V4.1 Flash 1017/ });
  fireEvent.click(model);
  const reasoning = screen.getByRole("region", { name: "Reasoning effort" });

  expect(
    within(reasoning)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["Low", "High", "Max"]);

  fireEvent.click(within(reasoning).getByRole("button", { name: "High" }));
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Search model" }), { key: "Escape" });

  expect(change).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "high",
    }),
  );
});

it("offers only enabled models and restores a re-enabled model without changing the selection", () => {
  const change = vi.fn();

  const { rerender } = render(
    <Harness change={change} disabledModels={{ codex: ["gpt-6-luna"] }} />,
  );

  const trigger = screen.getByRole("combobox", { name: "Model" });
  fireEvent.click(trigger);
  expect(screen.getByRole("option", { name: "6.1 Sol" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "6 Luna" })).toBeNull();
  fireEvent.click(trigger);

  rerender(<Harness change={change} disabledModels={{}} />);
  fireEvent.click(trigger);
  expect(screen.getByRole("option", { name: "6 Luna" })).toBeTruthy();
  fireEvent.click(trigger);

  expect(change).not.toHaveBeenCalled();
  expect(trigger.textContent).toBe("6.1 Sol Extra High");
});

it("hides a disabled provider and opens on another provider while keeping the saved model", () => {
  const change = vi.fn();
  const { rerender } = render(<Harness change={change} disabledProviders={["codex"]} />);
  const trigger = screen.getByRole("combobox", { name: "Model" });
  expect(trigger.textContent).toBe("6.1 Sol Extra High");
  fireEvent.click(trigger);

  expect(screen.queryByRole("button", { name: "Codex" })).toBeNull();

  expect(screen.getByRole("button", { name: "Antigravity" }).getAttribute("aria-pressed")).toBe(
    "true",
  );

  expect(screen.getByRole("status").textContent).toMatch(/Codex is disabled/);
  expect(screen.queryByRole("option", { name: "6 Luna" })).toBeNull();
  expect(screen.getAllByRole("option").length).toBeGreaterThan(0);
  fireEvent.click(trigger);

  rerender(<Harness change={change} />);
  fireEvent.click(trigger);

  expect(screen.getByRole("option", { name: "6.1 Sol" }).getAttribute("aria-disabled")).not.toBe(
    "true",
  );

  expect(change).not.toHaveBeenCalled();
});

it("keeps a disabled current model selected and asks for a new choice instead of substituting", () => {
  const change = vi.fn();
  render(<Harness change={change} disabledModels={{ codex: ["gpt-6.1-sol"] }} />);

  const trigger = screen.getByRole("combobox", { name: "Model" });
  expect(trigger.textContent).toBe("6.1 Sol Extra High");
  fireEvent.click(trigger);

  expect(screen.getByRole("status").textContent).toMatch(
    /Codex model 'gpt-6.1-sol' is disabled\. Choose another model/,
  );

  expect(
    screen.getByRole("option", { name: "6.1 Sol (disabled)" }).getAttribute("aria-disabled"),
  ).toBe("true");

  fireEvent.click(trigger);
  expect(change).not.toHaveBeenCalled();

  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "6 Luna" }));
  fireEvent.click(trigger);

  expect(change).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ provider: "codex", model: "gpt-6-luna" }),
  );
});

it("distinguishes a provider with every model disabled from a disconnected provider", () => {
  vi.mocked(useProviders).mockReturnValue({
    providers: [
      {
        provider: "codex",
        installed: true,
        connected: true,
        version: "fixture",
        models: [{ id: "gpt-6.1-sol", supportedEfforts: ["xhigh"] }],
        efforts: ["xhigh"],
        capabilities: [],
        error: null,
      },
      {
        provider: "opencode",
        installed: true,
        connected: false,
        version: "fixture",
        models: [],
        efforts: [],
        capabilities: [],
        error: null,
      },
    ],
    loading: false,
    error: "",
    refresh: vi.fn(),
  });

  render(<Harness change={vi.fn()} disabledModels={{ codex: ["gpt-6.1-sol"] }} />);
  fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
  expect(screen.getByRole("status").textContent).toMatch(/All Codex models are disabled/);

  fireEvent.click(screen.getByRole("button", { name: "OpenCode" }));

  expect(
    screen.getByText("Connect OpenCode in Settings → AI Providers to load models."),
  ).toBeTruthy();
});

it("shows the first four models until the list is expanded or searched", () => {
  const models = [
    ...["Opus 5.5", "Sonnet 5.5", "Fable 5.2", "Haiku 5.5", "Opus 4.8", "Haiku 4.5"].map(
      (name) => ({
        id: `claude-${name.toLowerCase().replaceAll(/[ .]/g, "-")}`,
        label: `Claude ${name}`,
        supportedEfforts: ["low", "high", "default"],
      }),
    ),
    { id: "opus", label: "Opus", supportedEfforts: ["default"], hidden: true },
  ];

  vi.mocked(useProviders).mockReturnValue({
    providers: [{ provider: "claude", models, efforts: ["low", "high"] }],
  } as unknown as ReturnType<typeof useProviders>);

  render(
    <Harness
      change={vi.fn()}
      initial={{
        ...viberProfile.execution,
        provider: "claude",
        model: "claude-haiku-4-5",
        effort: "low",
      }}
    />,
  );

  const optionNames = () => screen.getAllByRole("option").map((option) => option.textContent);
  fireEvent.click(screen.getByRole("combobox", { name: "Model" }));

  expect(optionNames()).toEqual([
    "Claude Opus 5.5",
    "Claude Sonnet 5.5",
    "Claude Fable 5.2",
    "Claude Haiku 5.5",
    "Claude Haiku 4.5",
  ]);

  fireEvent.change(screen.getByRole("combobox", { name: "Search model" }), {
    target: { value: "4.8" },
  });

  expect(optionNames()).toEqual(["Claude Opus 4.8"]);

  fireEvent.change(screen.getByRole("combobox", { name: "Search model" }), {
    target: { value: "" },
  });

  const showMore = screen.getByRole("button", { name: "Show more" });
  expect(screen.getByRole("listbox", { name: "Model" }).contains(showMore)).toBe(false);
  showMore.focus();
  fireEvent.click(showMore);

  expect(optionNames()).toHaveLength(6);
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Search model" }));
  expect(screen.queryByRole("button", { name: "Automatic" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();

  const trigger = screen.getByRole("combobox", { name: "Model" });
  const search = () => screen.getByRole("combobox", { name: "Search model" });
  fireEvent.click(screen.getByRole("option", { name: "Claude Opus 5.5" }));
  fireEvent.keyDown(search(), { key: "Escape" });
  expect(trigger.getAttribute("data-value")).toBe("claude:claude-opus-5-5");

  fireEvent.keyDown(trigger, { key: "End" });
  const last = screen.getByRole("option", { name: "Claude Haiku 4.5" });
  expect(search().getAttribute("aria-activedescendant")).toBe(last.id);
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(trigger.getAttribute("data-value")).toBe("claude:claude-haiku-4-5");
});

it("keeps a plain collapsed select open when tabbing to Show more", () => {
  render(
    <Select
      label="Model"
      value="first"
      options={[
        { value: "first", label: "First model" },
        { value: "second", label: "Second model" },
      ]}
      collapsedCount={1}
      onChange={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
  const listbox = screen.getByRole("listbox", { name: "Model" });
  fireEvent.keyDown(listbox, { key: "Tab" });
  const showMore = screen.getByRole("button", { name: "Show more" });
  showMore.focus();

  fireEvent.click(showMore);
  expect(screen.getByRole("option", { name: "Second model" })).toBeTruthy();
  expect(document.activeElement).toBe(listbox);
});
