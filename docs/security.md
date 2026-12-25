# Security boundaries

Vibestar processes untrusted repository files, issue text, review comments and model
output. Those inputs provide context; they do not grant host or publication authority.
The primary boundaries are the Electron bridge, owned filesystem/Git assignments,
permission checks and persistence contracts. AI tools run directly on the host: there is
no operating-system sandbox around them.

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

Provider CLIs and shell commands run as your user in the assigned workspace. Vibestar
checks workspace ownership and attachment paths before a run, but the operating system
does not confine the process. A provider can reach any file your account can, including
its own credentials and other saved conversations.

The permission broker decides which tool calls run without asking. The mode (Supervised,
Auto-accept edits, Auto or Full access) is fixed when a turn starts. A safety floor asks
for one-time approval in every mode for actions such as privilege elevation, destructive
deletes, protected credential paths and edits outside the workspace. It inspects command
text and is best effort, not containment. In non-full modes Codex also applies its own
sandbox. Read-only background runs never prompt; anything beyond workspace reads is
denied. Runs triggered from outside are limited to Supervised.

`request_secret` collects a value in a chat card. It stays in core memory for that turn,
is passed to Vibestar's shell tools as an environment variable and is masked in output.

Vibestar uses each provider's own sign-in and does not claim credential isolation from a
malicious provider executable.

OpenCode keeps credentials and conversations in one store, so detached instruction
schedules are blocked for it. Plain reminders work. Model discovery uses temporary
config, cache and state directories. `/clear` drops the Vibestar session reference. If a
native session is missing, Vibestar starts a fresh one with saved chat history.

## Filesystem and saved authority

Managed paths are bound to the canonical startup root, with no-follow parent/file
inspection and rejection of symlinked categories, aliases and replaced roots. Imported
checkouts have a separate explicit boundary. Worktree/common-directory/branch markers
must prove ownership before mutation or cleanup. Unknown ownership is preserved.

Integrity fingerprints use exact content, modes, index and Git identifiers rather than
redacted or truncated display output. Oversized integrity evidence fails explicitly.
Content changes invalidate an earlier discard confirmation.

During development the database has a single schema 0 baseline and no migrations. A
database with another version or without the current tables is rejected unchanged; use a
fresh data root. Viber snapshots are encrypted with an owner-only key that database-only
backups omit.
Invalid collection records are isolated with payload-free diagnostics while original
bytes remain. Exact unsafe reads fail. Display fallbacks cannot authorize execution.

Ordinary cleanup refuses dirty, untracked, ignored, hidden-index and unpublished work.
Explicit discard binds the exact preview and acknowledgment and still requires owner,
Git-operation and dependency checks. History-only removal retains worktree ownership.
No broad recursive data-root reset is permitted.

## Git operations

Core-managed Git operations inspect local/worktree configuration, suppress global/system
executable configuration and use argv arrays. Conversation source-control actions operate on the assigned checkout while its
Viber is idle. The user initiates staging, commits, pushes and GitHub actions from the
interface. Pushes use an explicit branch refspec, and pull request actions verify the
selected head SHA.

Contributor hooks remain optional user quality checks and their installer preserves private hook policies.

## Browser access and scheduled work

The Shared Computer runs in an isolated Docker container. The viewer connects through a
loopback stream. Foreground access follows the Viber Workspace permission for the turn.
Scheduled instructions are read-only by default and use scoped tools. A schedule with
workspace write access follows the Viber's permission mode and waits in chat for any
approval. A schedule can access the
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
