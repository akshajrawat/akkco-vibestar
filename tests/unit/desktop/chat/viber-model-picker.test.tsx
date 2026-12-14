// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";

import { ViberModelPicker } from "../../../../apps/desktop/features/vibers/ViberModelPicker";
import { useProviders } from "../../../../apps/desktop/hooks/useWorkspace";
import { viberProfile } from "../../../helpers/viber-fixtures";
import type { DisabledModels, ProviderId } from "../../../../apps/core/domain";

vi.mock("../../../../apps/desktop/hooks/useWorkspace", () => ({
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

it("keeps model and reasoning edits in one open picker with top provider bar and inline slider", () => {
  const change = vi.fn();
  render(<Harness change={change} />);
  const trigger = screen.getByRole("combobox", { name: "Model" });
  expect(trigger.textContent).toBe("6.1 Sol Extra High");
  fireEvent.click(trigger);

  expect(screen.queryByRole("option", { name: /default/i })).toBeNull();
  expect(screen.queryByRole("region", { name: "Reasoning effort" })).toBeNull();
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();

  const providersBar = screen.getByRole("group", { name: "Model providers" });
  expect(providersBar.className).not.toContain("flex-col");

  fireEvent.click(within(providersBar).getByRole("button", { name: "Antigravity" }));
  expect(screen.queryByRole("option", { name: "6 Luna" })).toBeNull();
  expect(screen.queryByRole("option", { name: /default/i })).toBeNull();
  expect(screen.getAllByRole("option", { name: "Gemini 3.8 Flash" })).toHaveLength(1);
  expect(screen.queryByRole("option", { name: /Flash.*(High|Medium|Low)/ })).toBeNull();

  fireEvent.click(screen.getByRole("option", { name: "Gemini 3.8 Flash" }));
  expect(screen.queryByRole("listbox")).toBeNull();

  const slider = screen.getByRole("slider", { name: "Reasoning effort" });
  expect(slider.getAttribute("aria-valuetext")).toBe("Low");
  expect(slider.getAttribute("aria-valuemin")).toBe("0");
  expect(slider.getAttribute("aria-valuemax")).toBe("2");
  expect(screen.getByText("Light reasoning for quick tasks")).toBeTruthy();

  expect(screen.getByRole("region", { name: "Reasoning effort" }).textContent).toContain(
    "Gemini 3.8 Flash Low",
  );

  expect(change).not.toHaveBeenCalled();

  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe("Medium");
  expect(trigger.textContent).toBe("Gemini 3.8 Flash Medium");
  expect(screen.getByText("Balanced reasoning and speed")).toBeTruthy();

  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe("High");
  expect(screen.getByText("Consumes usage limits faster")).toBeTruthy();

  fireEvent.keyDown(slider, { key: "ArrowLeft" });
  expect(slider.getAttribute("aria-valuetext")).toBe("Medium");
  expect(change).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Back to models" }));
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();
  const list = screen.getByRole("listbox", { name: "Model" });
  expect(document.activeElement).toBe(list);

  fireEvent.click(
    within(screen.getByRole("group", { name: "Model providers" })).getByRole("button", {
      name: "Codex",
    }),
  );

  fireEvent.keyDown(screen.getByRole("listbox", { name: "Model" }), { key: "Home" });
  fireEvent.keyDown(screen.getByRole("listbox", { name: "Model" }), { key: "Enter" });

  const codexSlider = screen.getByRole("slider", { name: "Reasoning effort" });
  expect(codexSlider.getAttribute("aria-valuemax")).toBe("1");
  fireEvent.keyDown(codexSlider, { key: "ArrowRight" });
  expect(codexSlider.getAttribute("aria-valuetext")).toBe("Extra High");
  expect(trigger.textContent).toBe("6.1 Sol Extra High");

  fireEvent.keyDown(codexSlider, { key: "ArrowLeft" });
  expect(codexSlider.getAttribute("aria-valuetext")).toBe("Low");
  fireEvent.keyDown(codexSlider, { key: "Escape" });
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();
  expect(document.activeElement).toBe(trigger);

  expect(change).toHaveBeenLastCalledWith(
    expect.objectContaining({
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "low",
    }),
  );
});

it("loads models through the provider RPC and saves a concrete selection", async () => {
  const { useProviders: actualUseProviders } = await vi.importActual<
    typeof import("../../../../apps/desktop/hooks/useWorkspace")
  >("../../../../apps/desktop/hooks/useWorkspace");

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
    expect(screen.queryByRole("listbox")).toBeNull();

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

  fireEvent.click(screen.getByRole("option", { name: "Gemini 3.8 Flash" }));
  const slider = screen.getByRole("slider", { name: "Reasoning effort" });
  fireEvent.keyDown(slider, { key: "Home" });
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
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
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
  expect(screen.queryByRole("listbox")).toBeNull();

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

  fireEvent.blur(screen.getByRole("listbox", { name: "Model" }), {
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

  fireEvent.click(screen.getByRole("option", { name: "Gemini 3.8 Flash" }));
  fireEvent.keyDown(screen.getByRole("slider", { name: "Reasoning effort" }), { key: "Home" });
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
  const slider = screen.getByRole("slider", { name: "Reasoning effort" });
  expect(slider.getAttribute("aria-valuemin")).toBe("0");
  expect(slider.getAttribute("aria-valuemax")).toBe("2");
  expect(slider.getAttribute("aria-valuetext")).toBe("Low");

  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe("High");

  expect(screen.getByRole("region", { name: "Reasoning effort" }).textContent).toContain(
    "OpenCode Go / DeepSeek V4.1 Flash 1017 High",
  );

  fireEvent.keyDown(slider, { key: "Escape" });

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

it("shows the first four models until the list is expanded", () => {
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

  expect(screen.queryByRole("combobox", { name: "Search model" })).toBeNull();

  const showMore = screen.getByRole("button", { name: "Show more" });
  expect(screen.getByRole("listbox", { name: "Model" }).contains(showMore)).toBe(false);
  showMore.focus();
  fireEvent.click(showMore);

  expect(optionNames()).toHaveLength(6);
  const list = () => screen.getByRole("listbox", { name: "Model" });
  expect(document.activeElement).toBe(list());
  expect(screen.queryByRole("button", { name: "Automatic" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();

  const trigger = screen.getByRole("combobox", { name: "Model" });
  fireEvent.click(screen.getByRole("option", { name: "Claude Opus 5.5" }));
  fireEvent.keyDown(screen.getByRole("slider", { name: "Reasoning effort" }), { key: "Escape" });
  expect(trigger.getAttribute("data-value")).toBe("claude:claude-opus-5-5");

  fireEvent.keyDown(trigger, { key: "End" });
  const last = screen.getByRole("option", { name: "Claude Haiku 4.5" });
  expect(list().getAttribute("aria-activedescendant")).toBe(last.id);
  fireEvent.keyDown(list(), { key: "Enter" });
  expect(trigger.getAttribute("data-value")).toBe("claude:claude-haiku-4-5");
});

it("opens the reasoning slider on model click and commits the slid effort once when the picker closes", () => {
  const change = vi.fn();

  render(
    <Harness
      change={change}
      initial={{
        ...viberProfile.execution,
        provider: "opencode",
        model: "opencode-go/step-5",
        effort: "default",
      }}
    />,
  );

  fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();

  fireEvent.click(screen.getByRole("option", { name: /DeepSeek V4.1 Flash 1017/ }));
  const slider = screen.getByRole("slider", { name: "Reasoning effort" });
  expect(document.activeElement).toBe(slider);
  expect(slider.getAttribute("aria-valuetext")).toBe("Low");
  expect(screen.getByText("Light reasoning for quick tasks")).toBeTruthy();

  vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({
    left: 0,
    right: 200,
    width: 200,
    top: 0,
    bottom: 24,
    height: 24,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });

  fireEvent.pointerDown(slider, { clientX: 200, pointerId: 1 });
  expect(slider.getAttribute("aria-valuetext")).toBe("Max");
  expect(screen.getByText("Consumes usage limits faster")).toBeTruthy();

  expect(screen.getByRole("region", { name: "Reasoning effort" }).textContent).toContain(
    "OpenCode Go / DeepSeek V4.1 Flash 1017 Max",
  );

  fireEvent.keyDown(slider, { key: "ArrowLeft" });
  expect(slider.getAttribute("aria-valuetext")).toBe("High");
  expect(change).not.toHaveBeenCalled();

  fireEvent.keyDown(slider, { key: "Escape" });
  expect(change).toHaveBeenCalledTimes(1);

  expect(change).toHaveBeenLastCalledWith(
    expect.objectContaining({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "high",
    }),
  );

  fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
  fireEvent.click(screen.getByRole("option", { name: "OpenCode Go / Step 5" }));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();

  expect(change).toHaveBeenLastCalledWith(
    expect.objectContaining({
      provider: "opencode",
      model: "opencode-go/step-5",
      effort: "default",
    }),
  );
});

it("supports keyboard traversal wrapping, skips disabled options, resets unsupported efforts, and restricts offered providers", () => {
  const change = vi.fn();

  render(
    <ViberModelPicker
      execution={{
        ...viberProfile.execution,
        provider: "codex",
        model: "gpt-6.1-sol",
        effort: "xhigh",
      }}
      providerPreferences={{
        disabled_models: { codex: ["gpt-6-luna"] },
        disabled_providers: [],
      }}
      providers={["codex", "antigravity"]}
      change={change}
    />,
  );

  const trigger = screen.getByRole("combobox", { name: "Model" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });

  // providers prop excludes OpenCode from the top provider bar
  const bar = screen.getByRole("group", { name: "Model providers" });
  expect(within(bar).getByRole("button", { name: "Codex" })).toBeTruthy();
  expect(within(bar).getByRole("button", { name: "Antigravity" })).toBeTruthy();
  expect(within(bar).queryByRole("button", { name: "OpenCode" })).toBeNull();

  // Switch to Antigravity and navigate with ArrowDown / ArrowUp / Home / End
  fireEvent.click(within(bar).getByRole("button", { name: "Antigravity" }));
  const list = screen.getByRole("listbox", { name: "Model" });
  fireEvent.keyDown(list, { key: "Home" });
  const firstId = screen.getByRole("option", { name: "Gemini 3.8 Flash" }).id;
  expect(list.getAttribute("aria-activedescendant")).toBe(firstId);

  // Wrapping backward from first option reaches the last enabled option (OSS 120B)
  fireEvent.keyDown(list, { key: "ArrowUp" });
  const lastId = screen.getByRole("option", { name: "OSS 120B" }).id;
  expect(list.getAttribute("aria-activedescendant")).toBe(lastId);

  // Wrapping forward from last returns to first
  fireEvent.keyDown(list, { key: "ArrowDown" });
  expect(list.getAttribute("aria-activedescendant")).toBe(firstId);

  // Pressing Enter opens the slider for Gemini 3.8 Flash and resets unsupported "xhigh" -> "low"
  fireEvent.keyDown(list, { key: "Enter" });
  const slider = screen.getByRole("slider", { name: "Reasoning effort" });
  expect(slider.getAttribute("aria-valuemin")).toBe("0");
  expect(slider.getAttribute("aria-valuemax")).toBe("2");
  expect(slider.getAttribute("aria-valuenow")).toBe("0");
  expect(slider.getAttribute("aria-valuetext")).toBe("Low");

  // ArrowUp / ArrowDown / End / Home work on the slider and clamp at boundaries
  fireEvent.keyDown(slider, { key: "ArrowLeft" });
  expect(slider.getAttribute("aria-valuetext")).toBe("Low");
  fireEvent.keyDown(slider, { key: "End" });
  expect(slider.getAttribute("aria-valuetext")).toBe("High");
  fireEvent.keyDown(slider, { key: "ArrowRight" });
  expect(slider.getAttribute("aria-valuetext")).toBe("High");
  fireEvent.keyDown(slider, { key: "ArrowDown" });
  expect(slider.getAttribute("aria-valuetext")).toBe("Medium");

  // Going back to the list and selecting a single-effort / automatic model closes the popover
  fireEvent.click(screen.getByRole("button", { name: "Back to models" }));
  fireEvent.click(screen.getByRole("option", { name: "Claude Sonnet 4.6 (Thinking)" }));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.queryByRole("slider", { name: "Reasoning effort" })).toBeNull();
  expect(document.activeElement).toBe(trigger);

  expect(change).toHaveBeenLastCalledWith(
    expect.objectContaining({
      provider: "antigravity",
      model: "claude-sonnet-4-6",
      effort: "default",
    }),
  );
});
