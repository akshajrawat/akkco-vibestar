import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import {
  defaultSettings,
  providerIds,
  type ProviderId,
  type ProviderPreferences,
} from "../../../core/domain";
import {
  enabledCatalog,
  modelAvailabilityError,
  providerDisabledError,
  providerNames,
  supportedEfforts,
  type ProviderDetection,
} from "../../../core/execution/providers/contracts";
import { useProviders } from "../../hooks/useWorkspace";
import { useOverlayPortal } from "../../components/ui/WorkspaceOverlay";
import { ProviderIcon } from "../../components/ui/ProviderIcon";
import { effortNames, ReasoningEffortCard } from "./ReasoningEffortCard";

const collapsedCount = 4;

export const modelName = (name: string) =>
  name
    .replace(/^GPT-/i, "")
    .replaceAll("-", " ")
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

interface ModelGroup {
  id: string;
  label: string;
  variants: ProviderDetection["models"];
  efforts: string[];
}

interface ModelOption {
  value: string;
  label: string;
  icon: React.ReactNode;
  disabled: boolean;
}

const adjustableFor = (provider: string, efforts: readonly string[]) =>
  provider === "claude" || (efforts.length === 1 && efforts[0] === "default")
    ? efforts.filter((effort) => effort !== "default")
    : [...efforts];

const groupModels = (provider: string, models: ProviderDetection["models"]) => {
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    if (model.hidden) {
      continue;
    }

    const suffix =
      provider === "antigravity"
        ? model.id.match(/-(low|medium|high|xhigh|max|ultra)$/)?.[1]
        : undefined;

    const fixed =
      suffix && model.supportedEfforts.length === 1 && model.supportedEfforts[0] === suffix;

    const id = fixed ? model.id.slice(0, -suffix.length - 1) : model.id;

    const label = fixed
      ? (model.label || id).replace(
          /\s+(?:\((?:low|medium|high|extra high|xhigh|max|ultra)\)|low|medium|high|extra high|xhigh|max|ultra)$/i,
          "",
        )
      : model.label || id;

    const group = groups.get(id) || { id, label: modelName(label), variants: [], efforts: [] };
    group.variants.push(model);
    group.efforts = [...new Set([...group.efforts, ...model.supportedEfforts])];
    groups.set(id, group);
  }

  const order = Object.keys(effortNames);
  for (const group of groups.values()) {
    group.efforts.sort((left, right) => order.indexOf(left) - order.indexOf(right));
  }

  return [...groups.values()];
};

/** Provider-tabbed model picker with an inline reasoning effort slider card. */
export const ViberModelPicker = ({
  execution,
  change,
  disabled = false,
  providerPreferences = defaultSettings,
  providers: offered = providerIds,
}: {
  execution: AgentProfile["execution"];
  change: (execution: AgentProfile["execution"]) => void;
  disabled?: boolean;
  providerPreferences?: ProviderPreferences;
  /** Providers the picker offers; others stay hidden. */
  providers?: readonly ProviderId[];
}) => {
  const { disabled_models: disabledModels, disabled_providers: disabledProviders } =
    providerPreferences;

  const { providers, loading, error, refresh } = useProviders();
  const overlay = useOverlayPortal();
  const generated = useId();
  const listId = `${generated}-options`;

  const enabledProviders = offered.filter((provider) => !disabledProviders.includes(provider));

  const initialProvider = useCallback(
    (provider: AgentProfile["execution"]["provider"]) =>
      disabledProviders.includes(provider) ? (enabledProviders[0] ?? provider) : provider,
    [disabledProviders, enabledProviders],
  );

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState(false);
  const openedRef = useRef(false);
  const committedRef = useRef<AgentProfile["execution"]>(execution);

  const [browsingProvider, setBrowsingProvider] = useState(() =>
    initialProvider(execution.provider),
  );

  const [draft, setDraft] = useState<AgentProfile["execution"] | null>(null);
  const draftRef = useRef<AgentProfile["execution"] | null>(null);
  draftRef.current = draft;

  const [showAll, setShowAll] = useState(false);
  const [active, setActive] = useState("");
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [reasoningFocusTick, setReasoningFocusTick] = useState(0);
  const [position, setPosition] = useState({ left: 0, top: 0, width: 360, maxHeight: 420 });

  const current = draft || execution;
  const reported = (provider: string) => providers.find((item) => item.provider === provider);
  const reportedBrowsing = reported(browsingProvider);
  const reportedSelected = reported(current.provider);
  const browsingDisabled = providerDisabledError(browsingProvider, disabledProviders);
  const selectedDisabled = providerDisabledError(current.provider, disabledProviders);

  const browsingCatalog = browsingDisabled
    ? undefined
    : reportedBrowsing && enabledCatalog(reportedBrowsing, disabledModels);

  const selectedProvider = selectedDisabled
    ? undefined
    : reportedSelected && enabledCatalog(reportedSelected, disabledModels);

  const selectionIssue =
    selectedDisabled ||
    (reportedSelected?.connected &&
      modelAvailabilityError(reportedSelected, current.model, disabledModels));

  const selectedGroups = groupModels(current.provider, selectedProvider?.models || []);

  const selectedGroup = selectedGroups.find((group) =>
    group.variants.some((model) => (current.model ? model.id === current.model : model.isDefault)),
  );

  const effortSuffix = `-${current.effort}`;

  const fallbackModel =
    current.provider === "antigravity" && current.model.endsWith(effortSuffix)
      ? current.model.slice(0, -effortSuffix.length)
      : current.model;

  const savedAlias = selectedProvider?.models.find(
    (model) => model.hidden && (current.model ? model.id === current.model : model.isDefault),
  );

  const name =
    selectedGroup?.label ||
    savedAlias?.label ||
    (current.model ? modelName(fallbackModel) : "Choose model");

  const effortLabel = effortNames[current.effort] || current.effort;

  const nameIncludesEffort =
    current.provider === "antigravity" &&
    name.toLowerCase().endsWith(` ${effortLabel.toLowerCase()}`);

  const sameProvider = browsingProvider === current.provider;

  const groups = sameProvider
    ? selectedGroups
    : groupModels(browsingProvider, browsingCatalog?.models || []);

  const selectedEfforts =
    selectedGroup?.efforts || supportedEfforts(selectedProvider, current.model);

  const adjustableEfforts = adjustableFor(current.provider, selectedEfforts);

  const options: ModelOption[] = groups.map((group) => ({
    value: `${browsingProvider}:${group.id}`,
    label: group.label,
    icon: <ProviderIcon provider={browsingProvider} model={group.id} />,
    disabled: !group.efforts.length,
  }));

  const value = `${current.provider}:${selectedGroup?.id || current.model}`;
  if (
    sameProvider &&
    current.model &&
    !savedAlias &&
    !options.some((option) => option.value === value)
  ) {
    options.push({
      value,
      label:
        selectedDisabled || disabledModels[current.provider]?.includes(current.model)
          ? `${name} (disabled)`
          : name,
      icon: <ProviderIcon provider={current.provider} />,
      disabled: true,
    });
  }

  const preview = options.filter(
    (option, index) => index < collapsedCount || option.value === value,
  );

  const collapsed = !showAll && preview.length < options.length;
  const filtered = collapsed ? preview : options;
  const available = filtered.filter((option) => !option.disabled);
  const currentOption = available.find((option) => option.value === active) || available[0];
  const activeId = currentOption ? `${listId}-${options.indexOf(currentOption)}` : undefined;

  const browsingName = providerNames[browsingProvider];

  const discoveryMessage =
    browsingDisabled ||
    (loading
      ? "Loading models…"
      : error ||
        reportedBrowsing?.error ||
        (reportedBrowsing && !reportedBrowsing.connected
          ? `Connect ${browsingName} in Settings → AI Providers to load models.`
          : reportedBrowsing && modelAvailabilityError(reportedBrowsing, "", disabledModels)) ||
        (reportedBrowsing
          ? `${browsingName} reported no models.`
          : "Connect a provider to load models."));

  const notice =
    (sameProvider || selectedDisabled) && selectionIssue
      ? selectionIssue
      : !groups.length && options.length > 0
        ? discoveryMessage
        : null;

  const showReasoningCard = reasoningOpen && sameProvider && adjustableEfforts.length > 1;

  const commitChange = useCallback(
    (next: AgentProfile["execution"]) => {
      if (JSON.stringify(next) !== JSON.stringify(committedRef.current)) {
        committedRef.current = next;
        change(next);
      }
    },
    [change],
  );

  const close = useCallback(
    (restore = true, pendingDraft?: AgentProfile["execution"] | null) => {
      if (!openedRef.current) {
        return;
      }

      openedRef.current = false;
      setOpen(false);
      setReasoningOpen(false);
      const finalDraft = pendingDraft !== undefined ? pendingDraft : draftRef.current;
      if (finalDraft) {
        commitChange(finalDraft);
      }

      draftRef.current = null;
      setDraft(null);
      setBrowsingProvider(initialProvider((finalDraft ?? execution).provider));
      if (restore) {
        triggerRef.current?.focus();
      }
    },
    [commitChange, execution, initialProvider],
  );

  const openPicker = (expand = false, edge?: "first" | "last") => {
    openedRef.current = true;
    committedRef.current = execution;
    draftRef.current = execution;
    setDraft(execution);
    setBrowsingProvider(initialProvider(execution.provider));
    setShowAll(expand);
    setReasoningOpen(false);

    if (edge === "first") {
      setActive(options.find((option) => !option.disabled)?.value || "");
    } else if (edge === "last") {
      setActive([...options].reverse().find((option) => !option.disabled)?.value || "");
    } else {
      setActive(value);
    }

    setOpen(true);
    if (!loading && !reportedSelected?.models.length) {
      void refresh();
    }
  };

  useLayoutEffect(() => {
    if (!open) {
      return;
    }

    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) {
        return;
      }

      const width = Math.min(Math.max(rect.width, 360), window.innerWidth - 24);
      const below = window.innerHeight - rect.bottom - 18;
      const above = rect.top - 18;
      const popup = popupRef.current;

      const contentHeight =
        (popup?.querySelector("[role='group']")?.getBoundingClientRect().height || 0) +
        (popup?.querySelector("[role='listbox']")?.scrollHeight || 0) +
        (popup?.querySelector("[aria-label='Reasoning effort']")?.getBoundingClientRect().height ||
          0) +
        20;

      const desiredHeight = Math.min(420, contentHeight > 20 ? contentHeight : 400);

      const useBelow = below >= Math.min(desiredHeight, above);
      const maxHeight = Math.max(180, Math.min(desiredHeight, useBelow ? below : above));
      const top = useBelow ? rect.bottom + 6 : Math.max(12, rect.top - maxHeight - 6);

      setPosition({
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        top,
        width,
        maxHeight,
      });
    };

    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, showReasoningCard, browsingProvider, showAll]);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }

    if (showReasoningCard) {
      sliderRef.current?.focus();
    } else {
      listRef.current?.focus();
    }
  }, [open, showReasoningCard, reasoningFocusTick]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const dismiss = (event: PointerEvent) => {
      if (
        !popupRef.current?.contains(event.target as Node) &&
        !triggerRef.current?.contains(event.target as Node)
      ) {
        close(false);
      }
    };

    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open, close]);

  useEffect(() => {
    if (open && activeId) {
      document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [open, activeId]);

  const chooseOption = (option: ModelOption) => {
    if (option.disabled || disabled || triggerRef.current?.matches(":disabled")) {
      return;
    }

    const separator = option.value.indexOf(":");
    const provider = option.value.slice(0, separator) as typeof current.provider;
    const id = option.value.slice(separator + 1);
    const group = groups.find((item) => item.id === id);
    if (!group) {
      return;
    }

    const groupAdjustable = adjustableFor(provider, group.efforts);
    const validEfforts = groupAdjustable.length > 0 ? groupAdjustable : group.efforts;

    const effort = validEfforts.includes(current.effort)
      ? current.effort
      : validEfforts[0] || current.effort;

    const model =
      group.variants.find((item) => item.supportedEfforts.includes(effort)) || group.variants[0];

    const next: AgentProfile["execution"] = {
      ...current,
      provider,
      model: model?.id || id,
      effort,
    };

    draftRef.current = next;
    setDraft(next);
    setActive(option.value);

    if (groupAdjustable.length > 1) {
      setReasoningOpen(true);
      setReasoningFocusTick((tick) => tick + 1);
    } else {
      close(true, next);
    }
  };

  const handleSelectEffort = (effort: string) => {
    const nextModel =
      selectedGroup?.variants.find((model) => model.supportedEfforts.includes(effort))?.id ||
      current.model;

    const next: AgentProfile["execution"] = { ...current, effort, model: nextModel };
    draftRef.current = next;
    setDraft(next);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        data-value={value}
        className="select-trigger select-trigger-chip flex w-full min-w-0 items-center gap-2 rounded-input border-0 text-left text-foreground [transition:background_var(--motion-fast)]"
        aria-label="Model"
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close() : openPicker())}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            const edge = event.key === "Home" ? "first" : event.key === "End" ? "last" : undefined;
            openPicker(event.key === "Home" || event.key === "End", edge);
          }
        }}
      >
        <ProviderIcon provider={current.provider} model={current.model} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 [&>*]:truncate">
          <span>
            {name}
            {(selectedGroup || current.model) &&
              (current.effort !== "default" || adjustableEfforts.includes("default")) &&
              !nameIncludesEffort && <span> {effortLabel}</span>}
          </span>
        </span>
      </button>
      {open &&
        createPortal(
          <div
            ref={popupRef}
            className="select-popover fixed z-[1500] flex flex-col overflow-hidden rounded-panel border-0 bg-surface-elevated p-0 ring-1 ring-inset ring-border-strong [box-shadow:0_16px_48px_var(--shadow)] animate-[surface-enter_var(--motion-enter)_ease-out] [&_.brand-openai]:bg-transparent [&_.brand-openai]:p-0 [&_.brand-openai]:invert"
            style={position}
            onMouseDown={(event) => event.stopPropagation()}
            onBlur={(event) => {
              if (
                event.relatedTarget !== triggerRef.current &&
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                close(false);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close();
              } else if (event.target !== listRef.current) {
                return;
              } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                event.preventDefault();
                if (!available.length) {
                  return;
                }

                const index = available.findIndex(
                  (option) => option.value === currentOption?.value,
                );

                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? available.length - 1
                      : (index + (event.key === "ArrowDown" ? 1 : -1) + available.length) %
                        available.length;

                const nextOption = available[next];
                if (nextOption) {
                  setActive(nextOption.value);
                }
              } else if (event.key === "Enter") {
                event.preventDefault();
                if (currentOption) {
                  chooseOption(currentOption);
                }
              }
            }}
          >
            {showReasoningCard ? (
              <ReasoningEffortCard
                modelLabel={name}
                effort={current.effort}
                efforts={adjustableEfforts}
                nameIncludesEffort={nameIncludesEffort}
                sliderRef={sliderRef}
                onSelectEffort={handleSelectEffort}
                onBack={() => setReasoningOpen(false)}
              />
            ) : (
              <>
                <div
                  className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-b-border-default bg-surface-sidebar px-3 py-2.5"
                  role="group"
                  aria-label="Model providers"
                >
                  {enabledProviders.map((provider) => {
                    const pressed = browsingProvider === provider;
                    return (
                      <button
                        key={provider}
                        type="button"
                        aria-label={providerNames[provider]}
                        title={providerNames[provider]}
                        aria-pressed={pressed}
                        className={`relative grid size-9 shrink-0 place-items-center rounded-control border-0 p-0 transition-colors ${
                          pressed
                            ? "bg-surface-selected after:absolute after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-ink-secondary after:content-['']"
                            : "bg-transparent hover:bg-surface-selected"
                        }`}
                        onClick={() => setBrowsingProvider(provider)}
                      >
                        <ProviderIcon provider={provider} size={24} />
                      </button>
                    );
                  })}
                </div>
                {notice && (
                  <p
                    className="mx-3.5 shrink-0 pt-2.5 text-[12px] text-ink-secondary"
                    role="status"
                  >
                    {notice}
                  </p>
                )}
                <div
                  ref={listRef}
                  id={listId}
                  role="listbox"
                  aria-label="Model"
                  aria-activedescendant={activeId}
                  tabIndex={0}
                  className="select-options min-h-0 flex-1 overflow-auto overscroll-contain px-2 py-2 [outline:none]"
                >
                  {filtered.map((option) => (
                    <div
                      id={`${listId}-${options.indexOf(option)}`}
                      key={option.value}
                      data-value={option.value}
                      role="option"
                      aria-selected={option.value === value}
                      aria-disabled={option.disabled || undefined}
                      className={`select-option mx-0 my-0.5 flex min-h-10 min-w-0 cursor-pointer items-center gap-2.5 rounded-control px-3 py-2 text-[14px] aria-disabled:cursor-not-allowed aria-disabled:text-ink-disabled aria-selected:font-[550] ${
                        currentOption === option ? "bg-surface-selected" : "hover:bg-surface-hover"
                      }`}
                      onPointerMove={() => !option.disabled && setActive(option.value)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => chooseOption(option)}
                    >
                      {option.icon}
                      <span className="min-w-0 flex-1 truncate">{option.label}</span>
                      {option.value === value && (
                        <Check
                          size={15}
                          className="shrink-0 text-ink-secondary"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  ))}
                  {!filtered.length && (
                    <p className="p-4 text-center text-xs text-ink-secondary" role="status">
                      {discoveryMessage}
                    </p>
                  )}
                </div>
                {collapsed && (
                  <button
                    type="button"
                    aria-controls={listId}
                    className="mx-2 mb-2 shrink-0 rounded-control border-0 bg-transparent px-3 py-2 text-left text-[13px] text-ink-secondary hover:bg-surface-hover"
                    onClick={() => {
                      listRef.current?.focus();
                      setShowAll(true);
                    }}
                  >
                    Show more
                  </button>
                )}
              </>
            )}
          </div>,
          overlay?.current || document.body,
        )}
    </>
  );
};
