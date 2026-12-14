import type { Settings } from "../../lib/types";
import { memoryProviderIds } from "../../../core/domain";
import {
  permissionModeLabels,
  permissionModes,
  type PermissionMode,
} from "../../../core/execution/permissions/contracts";
import { Select } from "../../components/ui/Select";
import { ViberModelPicker } from "../vibers/ViberModelPicker";
import { useProviders } from "../../hooks/useWorkspace";
import { cheapestMemoryModel, runsMemoryInBackground } from "../../../core/vibers/memory/model";

const memoryIntervalOptions: { value: Settings["viber_memory"]["interval"]; label: string }[] = [
  { value: "manual", label: "Manual only" },
  { value: "12h", label: "Every 12 hours" },
  { value: "1d", label: "Every day" },
  { value: "2d", label: "Every 2 days" },
  { value: "3d", label: "Every 3 days" },
  { value: "4d", label: "Every 4 days" },
  { value: "5d", label: "Every 5 days" },
  { value: "6d", label: "Every 6 days" },
  { value: "7d", label: "Every week" },
];

export const GeneralSettings = ({
  value,
  setValue,
  editors,
}: {
  value: Settings;
  setValue: (value: Settings) => void;
  editors: { id: string; label: string }[];
}) => {
  const { providers } = useProviders();

  const detections = memoryProviderIds.map((provider) => ({
    provider,
    detection: providers.find((entry) => entry.provider === provider),
  }));

  // A saved model stays reachable even when its provider lost the ability, so it can be changed.
  const memoryProviders = detections
    .filter(
      ({ provider, detection }) =>
        !detection ||
        runsMemoryInBackground(provider, detection) ||
        provider === value.viber_memory.model?.provider,
    )
    .map(({ provider }) => provider);

  const memoryModel = value.viber_memory.model ?? cheapestMemoryModel(detections, value);

  return (
    <>
      <section className="settings-section p-[8px_0_24px] settings-general-section">
        <h2>Viber Workspaces</h2>
        <div className="settings-card">
          <label className="settings-row">
            <span>
              Default editor
              <small>
                Choose the editor used to open Viber worktrees and repository checkouts.
              </small>
            </span>
            <Select
              label="Default editor"
              value={value.default_editor}
              onChange={(editor) =>
                setValue({ ...value, default_editor: editor as Settings["default_editor"] })
              }
              options={[
                { value: "", label: "Choose when opening" },
                ...editors.map((editor) => ({ value: editor.id, label: editor.label })),
                ...(value.default_editor &&
                !editors.some((editor) => editor.id === value.default_editor)
                  ? [
                      {
                        value: value.default_editor,
                        label: `${value.default_editor} (unavailable)`,
                      },
                    ]
                  : []),
              ]}
            />
          </label>
          <label className="settings-row">
            <span>
              Concurrency
              <small>
                Set how many concurrent runs can execute at the same time across your workspace.
              </small>
            </span>
            <Select
              label="Concurrency"
              value={String(value.concurrency)}
              onChange={(concurrency) => setValue({ ...value, concurrency: Number(concurrency) })}
              options={[1, 2, 3, 4].map((item) => ({ value: String(item), label: String(item) }))}
            />
          </label>
          <label className="settings-row">
            <span>
              Permission
              <small>
                Choose whether Vibers ask before using Shared Computer or get access automatically.
                This includes shared files, the desktop, and signed-in browser accounts on writable
                turns.
              </small>
            </span>
            <Select
              label="Permission"
              value={value.viber_workspace_permission}
              onChange={(permission) =>
                setValue({
                  ...value,
                  viber_workspace_permission: permission as Settings["viber_workspace_permission"],
                })
              }
              options={[
                { value: "always-ask", label: "Always ask" },
                { value: "full-permission", label: "Full permission" },
              ]}
            />
          </label>
          <label className="settings-row">
            <span>
              Default permissions
              <small>Choose the default permission level for new Viber chats and teams.</small>
            </span>
            <Select
              label="Default permissions"
              value={value.default_permission_mode}
              onChange={(mode) =>
                setValue({ ...value, default_permission_mode: mode as PermissionMode })
              }
              options={permissionModes.map((mode) => ({
                value: mode,
                label: permissionModeLabels[mode].label,
                description: permissionModeLabels[mode].description,
              }))}
            />
          </label>
          <div className="settings-row grid-cols-[minmax(0,1fr)_auto]!">
            <span>
              <span id="allow-viber-communication">Allow Vibers to talk with each other</span>
              <small id="allow-viber-communication-description">
                Lets Vibers share files and use the desktop through Shared Computer.
              </small>
            </span>
            <button
              type="button"
              role="switch"
              aria-labelledby="allow-viber-communication"
              aria-describedby="allow-viber-communication-description"
              aria-checked={value.allow_viber_communication}
              className="group relative h-6 w-11 shrink-0 rounded-full bg-neutral-950 aria-checked:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              onClick={() =>
                setValue({
                  ...value,
                  allow_viber_communication: !value.allow_viber_communication,
                })
              }
            >
              <span className="absolute top-0.5 left-0.5 size-5 rounded-full bg-neutral-500 transition-transform group-aria-checked:translate-x-5 group-aria-checked:bg-neutral-400 motion-reduce:transition-none" />
            </button>
          </div>
        </div>
      </section>
      <section className="settings-section p-[8px_0_24px] settings-general-section">
        <h2>Memory</h2>
        <div className="settings-card">
          <div className="settings-row grid-cols-[minmax(0,1fr)_auto]!">
            <span>
              <span id="enable-memory">Enable memory</span>
              <small id="enable-memory-description">
                Each Viber keeps a memory document built from your chats with it. Chats are sent to
                the memory model&rsquo;s provider when memory updates.
              </small>
            </span>
            <button
              type="button"
              role="switch"
              aria-labelledby="enable-memory"
              aria-describedby="enable-memory-description"
              aria-checked={value.viber_memory.enabled}
              className="group relative h-6 w-11 shrink-0 rounded-full bg-neutral-950 aria-checked:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              onClick={() =>
                setValue({
                  ...value,
                  viber_memory: { ...value.viber_memory, enabled: !value.viber_memory.enabled },
                })
              }
            >
              <span className="absolute top-0.5 left-0.5 size-5 rounded-full bg-neutral-500 transition-transform group-aria-checked:translate-x-5 group-aria-checked:bg-neutral-400 motion-reduce:transition-none" />
            </button>
          </div>
          <div className="settings-row">
            <span>
              Memory model
              <small>Defaults to the most economical model of your connected providers.</small>
            </span>
            <ViberModelPicker
              execution={{
                ...(memoryModel ?? {
                  provider: memoryProviders[0] ?? "codex",
                  model: "",
                  effort: "",
                }),
                timeout_secs: 120,
                access: "read-only",
                output: "conversation",
              }}
              providers={memoryProviders}
              disabled={!value.viber_memory.enabled}
              providerPreferences={value}
              change={({ provider, model, effort }) => {
                const memoryProvider = memoryProviders.find((id) => id === provider);
                if (memoryProvider) {
                  setValue({
                    ...value,
                    viber_memory: {
                      ...value.viber_memory,
                      model: { provider: memoryProvider, model, effort },
                    },
                  });
                }
              }}
            />
          </div>
          <label className="settings-row">
            <span>
              Update memory
              <small>
                A missed update runs the next time Vibestar opens. Sync memory in the sidebar
                updates it now.
              </small>
            </span>
            <Select
              label="Update memory"
              value={value.viber_memory.interval}
              disabled={!value.viber_memory.enabled}
              onChange={(interval) =>
                setValue({
                  ...value,
                  viber_memory: {
                    ...value.viber_memory,
                    interval: interval as Settings["viber_memory"]["interval"],
                  },
                })
              }
              options={memoryIntervalOptions}
            />
          </label>
        </div>
      </section>
      <section className="settings-section p-[8px_0_24px] settings-general-section">
        <h2>Notifications</h2>
        <div className="settings-card">
          <label className="settings-row">
            <span>
              Notification preference
              <small>Errors, required input and blocking runtime updates always appear.</small>
            </span>
            <Select
              label="Notification preference"
              value={value.notification_preference}
              onChange={(preference) =>
                setValue({
                  ...value,
                  notification_preference: preference as Settings["notification_preference"],
                })
              }
              options={[
                { value: "necessary", label: "Necessary only" },
                { value: "all", label: "All notifications" },
              ]}
            />
          </label>
        </div>
      </section>
    </>
  );
};
