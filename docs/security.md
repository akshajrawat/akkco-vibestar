# Security boundaries

Vibestar processes untrusted repository files, issue text, review comments and model
output. Those inputs provide context; they do not grant host or publication authority.
The primary boundaries are the Electron bridge, owned filesystem/Git assignments,
execution sandbox and persistence contracts.

## Renderer and transport

Electron keeps context isolation and Chromium sandboxing enabled and Node integration
disabled. Main-frame sender checks protect the narrow preload API. Navigation,
webviews and arbitrary new windows are refused. Markdown skips raw HTML.
The core validates request envelopes and domain payloads. Confirmation fields and
current owner checks are enforced by the host, not by dialog visibility.
Compatibility negotiation blocks unsupported mutations against stale helpers.

## Execution and provider trust

Processes use argv arrays, bounded input/output, deadlines, filtered environments and
process-group cancellation. Restart checks PID plus process-start identity before
terminating a saved process. Provider and terminal output is redacted across stream
chunks before events, snapshots and logs; redaction remains best effort.

Bubblewrap starts from an empty root and an explicit mount manifest. Only the assigned
worktree, permitted system/toolchain/runtime paths, managed artifacts and selected
provider state are exposed. Each invocation captures explicit read-only or
Read-only operations keep source and Git mounts read-only.
Codex implementation commands can use the network for test servers inside this
filesystem boundary. Dependency installation and auto-download are prohibited by agent
instructions; npm defaults to offline/no-confirm operation and pip uses no index.
Existing ignored dependency directories, including nested packages, are mounted read-only
only at canonical, untracked, empty worktree destinations.
Implementation and PTYs have their assigned worktree access. Missing isolation fails
closed. Dependency reuse is read-only and requires safe ignored/untracked ownership.

Official provider authentication/session directories remain accessible because those
CLIs must authenticate and keep conversations. The provider process is trusted within
that boundary. Vibestar does not read, deserialize or copy OAuth credentials, and does
not claim complete credential isolation from a malicious provider executable. Provider
sandboxes and official account restrictions remain separate requirements.

OpenCode V2 stores its credentials and conversation transcripts together. Every
OpenCode sandbox mounts the live provider directories as read-only lower layers under
temporary in-memory write layers, so each turn sees the current host login and all
provider writes are discarded when it exits. Vibestar persists only the conversation's
own native session, through OpenCode's `session export` and `session import` commands,
in a private directory per Viber session or team workspace under its data root.
Credentials and unrelated sessions never enter that directory. Each directory admits
one sandbox at a time and is released only after that sandbox has fully shut down.
Other conversations run concurrently. Runs without either scope keep nothing. The
session directory is always the private workspace, and Shared Computer files are
attached only on turns that are granted them. Code running inside an OpenCode sandbox can still read the mounted host OpenCode directories, including unrelated sessions, because OpenCode needs that store for its credentials. Vibestar cannot narrow those reads until OpenCode keeps credentials apart from history. Discovery probes mount the same directories the same way. They send no prompts and attach no MCP servers. Only the
top-level session is exported. Child sessions created by OpenCode's task tool are not
preserved, so a resumed subagent starts without its earlier messages. Live
provider directories must resolve outside Vibestar’s managed data root.

OpenCode supports plain reminders. Detached instruction schedules are blocked
because the foreground store contains credentials and chat history. ACP allows a
one-time permission only for an attached, registered Vibestar tool during the active
prompt for the confirmed session. Bubblewrap enforces filesystem and process
isolation.

## Filesystem and saved authority

Managed paths are bound to the canonical startup root, with no-follow parent/file
inspection and rejection of symlinked categories, aliases and replaced roots. Imported
checkouts have a separate explicit boundary. Worktree/common-directory/branch markers
must prove ownership before mutation or cleanup. Unknown ownership is preserved.

Integrity fingerprints use exact content, modes, index and Git identifiers rather than
redacted or truncated display output. Oversized integrity evidence fails explicitly.
Content changes invalidate pending review, discard authority.

SQLite upgrades normally take a private backup and validate foreign keys transactionally.
The Viber snapshot upgrade encrypts existing snapshots in place and compacts the
database to avoid creating a new plaintext backup. Older backups may still contain
plaintext snapshots. Exact recovery from a database backup requires its matching
owner-only snapshot key, which database-only backups omit.
Invalid collection records are isolated with payload-free diagnostics while original
bytes remain. Exact unsafe reads fail. Display fallbacks cannot authorize execution.
Root migration preserves staged journals, imported-worktree boundaries and recovery.

Ordinary cleanup refuses dirty, untracked, ignored, hidden-index and unpublished work.
Explicit discard binds the exact preview and acknowledgment and still requires owner,
Git-operation and dependency checks. History-only removal retains worktree ownership.
No broad recursive data-root reset is permitted.

## Git operations

Core-managed Git operations inspect local/worktree configuration, suppress global/system
executable configuration and use argv arrays. Agent and verification processes remain
sandboxed. The application no longer stages, commits or publishes through dedicated RPCs.

Historical Git journals remain protected by persistence/recovery and storage checks.
No old journal or saved preset can authorize a new commit or push. Contributor hooks
remain optional user quality checks and their installer preserves private hook policies.

## Evidence and explicit execution

Observed command exits, model-reported tests and environmental prerequisites remain
separate. Missing/skipped/unknown evidence is not a pass. Required historical checks
and unresolved application failures survive restarts.

Viber profile creation and appearance edits are idle. Viber conversation turns require explicit requests. Messages are
Viber session scoped; selected context is bounded before inference. Retired entity
mutations are not registered and cannot be forwarded to old helpers. Historical conversion
preserves unknown authority and raw source bytes without using current defaults as
missing execution settings. Core startup
requests are deduplicated; interrupted, cancelled or failed operations are not replayed.
Filtering or refreshing metadata does not start inference. Incomplete/cancelled
attempts preserve evidence without inventing a completed baseline.

## Verification and reports

Run deterministic security and relevant integration regressions for boundary changes.
Use fake secrets, disposable roots, inert providers and local remotes. Do not probe
real credentials or publish to GitHub as part of ordinary testing.

For a sensitive report, use a private maintainer contact or private security reporting
channel when available. Include affected behavior and a minimal isolated reproduction;
do not attach real credentials, private issue data or personal SQLite/log files.
There is no promised response SLA or claimed formal disclosure program.

The [architecture overview](../ARCHITECTURE.md) maps the trusted modules, and the
[testing guide](testing.md) describes the isolated security and integration fixtures.
