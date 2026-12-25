# Architecture

Vibestar is an Electron desktop app. The renderer presents the interface, and a local Node core owns processes, Git workspaces, and saved state.

```mermaid
flowchart LR
  UI[React renderer] --> Preload[Isolated Electron preload]
  Preload --> Main[Electron main]
  Main <-->|Validated JSON lines over stdio| Core[Node core in Linux or WSL]
  Core --> DB[(SQLite)]
  Core --> Git[Owned Git workspaces and worktrees]
  Core --> Permissions[Permission checks]
  Permissions --> CLI[Provider CLIs on the host]
  Core --> GH[GitHub CLI]
  Core --> Docker[Shared Computer in Docker]
  Docker -->|Loopback desktop stream| UI
```

Electron and the core both run on Linux. On Windows, Electron runs natively and starts the core in the selected WSL distribution. The core uses the desktop's time zone for local scheduling, Usage day boundaries, agent shells, and the Shared Computer. The preload exposes a typed API and the main process validates the sender. The core validates requests and enforces workspace ownership.

## Repository layout

| Area                                                | Ownership                                                                                                                                                         |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/electron/`                                    | Window lifecycle, preload API, core bridge, and Windows/WSL setup                                                                                                 |
| `apps/desktop/app/`                                 | App composition, navigation, notifications, and tool overlays                                                                                                     |
| `apps/desktop/features/`                            | Feature-owned UI. Shared chat drafts, output, and composer live in `chat/`. Viber-specific conversation and avatar UI live in `vibers/`.                          |
| `apps/desktop/components/ui/`, `hooks/`, and `lib/` | Reusable UI controls, hooks, and renderer infrastructure                                                                                                          |
| `apps/core/rpc/`                                    | Request validation and dispatch. `apps/core/rpc.ts` composes services.                                                                                            |
| `apps/core/vibers/`, `teams/`, and `delegations/`   | Profiles and direct chat, Team chat, and Viber-to-Viber work. Viber memory and continuity each have their own folder.                                             |
| `apps/core/execution/`                              | Run coordination, permissions, provider adapters, terminals, and output. Antigravity and OpenCode share ACP parsing and output normalization in `providers/acp/`. |
| `apps/core/scheduling/` and `tools/scheduling/`     | Schedule records, clock calculations, dispatch, and result handling. Native tool inputs and evidence access live with the tool adapter.                           |
| `apps/core/computers/` and `tools/computer/`        | Docker desktop lifecycle and streaming. Agent browser tools live under `tools/`.                                                                                  |
| `apps/core/workspace/`, `github/`, and `storage/`   | Workspace ownership, Git operations, repository discovery and catalog, SQLite, and recovery                                                                       |
| `scripts/` and `scripts/lint/`                      | Build and development entry points, smoke checks, and the local ESLint plugin                                                                                     |
| `tests/`                                            | Unit, integration, and security suites. Unit and integration folders group related coverage by feature.                                                           |

Shared runtime contracts live with their domain. Renderer imports use those contracts and the typed preload API to cross process boundaries.

## Conversations and scheduled work

A Viber has one direct conversation. The first send prepares its workspace. A Team has a shared conversation, with a distinct provider thread for each participating Viber. The composer selects the provider, model, and effort for a turn. Codex, Claude Code, Antigravity, and OpenCode each keep their own native session identity. On a provider switch, Vibestar hands off saved chat context. When resuming an existing thread, Vibestar can supply messages that arrived since its last completed turn.

The scheduler reads eligible occurrences from SQLite. Reminders deliver directly to chat. Supported providers can run detached instruction schedules with scoped tools and send their results to the owning chat. Browser-dependent schedules use the listed origins and pause for a user sign-in when required.

The Shared Computer provides a persistent Linux desktop for interacting with Chromium and shared files. Agent access is governed by Viber Workspace permissions. Viber work continues when the desktop viewer closes.

## Persistence and recovery

SQLite and managed files live under the selected data root. The core validates saved records as it reads them, preserves incompatible database bytes for recovery, and checks workspace ownership before mutations or cleanup. See the [security guide](docs/security.md) for execution and storage boundaries.

[Feature map](FEATUREMAP.md) · [Development](docs/development.md) · [Testing](docs/testing.md) · [Third-party notices](docs/third-party-notices.md)
