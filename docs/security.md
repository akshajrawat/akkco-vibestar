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
provider state are exposed. Read-only operations keep source and Git mounts read-only.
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

OpenCode V2 stores credentials and conversation transcripts in the same native
database. Foreground sandboxes write directly to the CLI's live data directory,
including its SQLite journal. A sandbox can read and modify credentials and other
OpenCode sessions in that directory. OpenCode keeps the transcript across turns
and cancellations. Config, cache and state writes remain temporary. Discovery uses
temporary mounts for all four directories and sends no prompts or MCP servers.
Provider directories must resolve outside Vibestar’s managed data root. Viber
sessions use their private workspace as the session directory and attach Shared
Computer files only when granted. `/clear` drops the Vibestar session reference.
Old exports are left on disk and are no longer read. If the native session is
missing, Vibestar uses its existing recovery path to start a fresh session with
saved chat history.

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
Content changes invalidate an earlier discard confirmation.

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
sandboxed. Conversation source-control actions operate on the assigned checkout while its
Viber is idle. The user initiates staging, commits, pushes and GitHub actions from the
interface. Pushes use an explicit branch refspec, and pull request actions verify the
selected head SHA.

Historical Git journals remain protected by persistence/recovery and storage checks.
No old journal or saved preset can authorize a new commit or push. Contributor hooks
remain optional user quality checks and their installer preserves private hook policies.

## Browser access and scheduled work

The Shared Computer runs in an isolated Docker container. The viewer connects through a
loopback stream. Foreground access follows the Viber Workspace permission for the turn.
Docker development commands run in separate containers with only the assigned managed
worktree mounted. The Git directory, user checkout, Shared Computer home and GitHub
credentials stay on the host. The core brokers GitHub access and transfers changes
between checkouts with an isolated Git index and conflict detection.
Scheduled instructions use a read-only run with scoped tools. A schedule can access the
origins it lists when **Allow Vibers to talk with each other** is enabled. A site that
requires sign-in can pause the run and open a sign-in request in chat. Page content is
treated as untrusted data.

Viber profile creation and appearance edits leave the Viber idle. Chat messages are scoped to
their conversation, and selected context is bounded before inference. Saved requests are
deduplicated. Interrupted turns retain their recovery state so a user can decide how to continue.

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
