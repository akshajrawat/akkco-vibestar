```mermaid
sequenceDiagram
    actor User
    participant Chat as Viber chat
    participant Codex as Codex thread
    participant AGY as Antigravity ACP thread
    participant OC as OpenCode ACP thread
    participant Print as Antigravity print mode

    participant Provider as Turn provider
    Note over Chat: History scrolls beneath the fading black header
    User->>Chat: Send avatar-colored message to Codex
    Chat->>Codex: Start thread with message
    Codex-->>Chat: Reply and tool activity
    Note over Chat: Tool activity shows only messages with text
    Note over Chat: Reasoning stays in one disclosure across invisible usage updates<br/>Visible tool activity starts a new reasoning group
    Note over Chat: A live turn shows three bouncing dots<br/>Click to expand its activity, click again or outside to close
    Note over Chat: The newest progress text shows above the typing dots and is replaced by each newer one<br/>The final reply replaces it and the dots close; older progress opens from the dots
    Note over Chat: Routine provider startup output goes to logs, live and on reload<br/>Tool activity and provider errors stay visible
    Note over Chat: A finished turn keeps only the permanent reply
    User->>Chat: Select an Antigravity model
    Chat-->>User: Context handoff pending · Codex model → Antigravity model
    User->>Chat: Send
    Note over Chat: Select intact saved history by priority and show it in chronological order
    Chat->>AGY: Negotiate ACP v1 initialize and create session
    AGY-->>Chat: Return session ID, set scoped mode and config
    Chat->>AGY: Dispatch budgeted history and the current instruction
    AGY-->>Chat: Stream message and tool call updates
    User->>Chat: Switch to OpenCode and send
    Chat->>OC: Negotiate ACP v1 initialize and create session
    OC-->>Chat: Return session ID and model, effort and mode controls
    Chat->>OC: Select the exact opencode-go model, effort and plan/build mode
    OC-->>Chat: Confirm the reported configuration values
    Chat->>OC: Dispatch prompt with scoped MCP tools
    Note over Chat,OC: Only attached Vibestar tools can be approved during this prompt
    OC-->>Chat: Stream message, thought and tool updates
    Note over OC: OpenCode writes to its native store during the turn<br/>Stop preserves the transcript in that store<br/>Continue uses the same native session ID<br/>/clear drops the saved session reference
    Note over Chat,OC: The session stays in the private workspace<br/>Shared Computer files are attached only when shared
    Note over Chat,OC: Creating or converting a schedule to an OpenCode instruction is blocked
    User->>Chat: Switch back to Codex and send
    Chat->>Codex: Resume saved thread with unseen exchanges and the new instruction
    opt User asks about a previous message or Continue
        Codex->>Chat: Call read_conversation_history
        Chat-->>Codex: List saved items and the latest Continue's linked message ID
        Codex->>Chat: Read an item by ID
        Chat-->>Codex: Return chunks of saved text, including messages before /clear
    end
    Codex-->>Chat: Reply
    User->>Chat: Continue an OpenCode thread after restart
    alt OpenCode supports session resume
        Chat->>OC: Resume the saved OpenCode session ID
    else OpenCode supports session load
        Chat->>OC: Load the saved OpenCode session ID
        OC-->>Chat: Replay saved messages during setup
        Note over Chat: Keep replay out of the new turn and its logs
    end
    alt OpenCode confirms the session
        OC-->>Chat: Confirm the session and reported configuration
        Chat->>OC: Dispatch only the new instruction
    else The native session is missing
        Chat->>OC: Start a fresh session with Viber instructions, saved history and the new instruction
    end
    User->>Chat: Switch to Antigravity and resume
    alt Saved thread was confirmed through ACP
        Chat->>AGY: Resume saved ACP session ID
        AGY-->>Chat: Confirm resumed session
        Chat->>AGY: Dispatch new prompt
        AGY-->>Chat: Stream reply
    else Saved thread is print mode or has unknown origin
        Chat->>Print: Request saved thread ID
        alt Print mode confirms the saved ID
            Chat->>Print: Dispatch new prompt
            Print-->>Chat: Stream reply
        else Print mode cannot confirm the ID
            Chat->>AGY: Start a fresh session and restore saved context
        end
    end
    User->>Chat: Edit the Viber's instructions or access, then send or Continue
    Chat->>Provider: Resume the same native session under the current access
    Chat->>Provider: Dispatch the updated instructions with the next message
    Note over Chat,Provider: Instructions are sent again until a turn completes<br/>Renaming or restyling the Viber sends nothing extra<br/>Only /clear or a confirmed missing session starts fresh
    User->>Chat: Choose another model or effort and send
    alt Antigravity ACP
        Chat->>AGY: Set scoped mode, model and thought_level
        AGY-->>Chat: Acknowledge each setting
        Chat->>AGY: Dispatch prompt
        User->>Chat: Stop response
        Chat->>AGY: Send session/cancel
        opt ACP requests tool permission during shutdown
            Chat-->>AGY: Return cancelled permission outcome
        end
        opt ACP acknowledges within grace period
            AGY-->>Chat: Reply to prompt with cancelled
            Chat->>AGY: Close stdin
        end
        opt ACP process stays open past grace period
            Chat->>AGY: Interrupt process
        end
    else Antigravity print mode
        Chat->>Print: Run with selected model and effort arguments
        User->>Chat: Stop response
        Chat->>Print: Interrupt process
    else Codex
        Chat->>Codex: Start turn with selected model and effort
        User->>Chat: Stop response
        Chat->>Codex: Send turn/interrupt or interrupt process during setup
    else OpenCode
        Chat->>OC: Dispatch prompt
        User->>Chat: Stop response
        Chat->>OC: Send session/cancel
        alt ACP acknowledges within grace period
            OC-->>Chat: Reply to prompt with cancelled
            Chat->>OC: Close stdin
        else ACP process stays open past grace period
            Chat->>OC: Interrupt process without an acknowledgment
        end
    end
    Note over Chat: Stop preserves the draft and records whether the prompt was dispatched
    alt Latest run is interrupted or usage-limited and can resume
        Chat-->>User: Show Play while idle with an empty draft and no pending user action
        User->>Chat: Play
        alt Prompt was already dispatched and the same session can resume
            Chat->>Provider: Reopen the native session and send Continue where you left off
            opt The native session is missing or corrupt
                Chat-->>User: Show the resume failure
            end
        else Prompt was never dispatched
            Chat->>Provider: Submit the saved instruction
        end
    else Latest run completed or its delivered prompt cannot resume
        Chat-->>User: Show Send
    end
    User->>Chat: Send /clear
    alt Viber has an active turn
        Chat-->>User: Wait for the turn to finish
    else Viber is idle
        Chat-->>User: Confirm reset and keep the saved transcript and files
        User->>Chat: Send another message
        Chat->>Codex: Start a fresh thread
    end
```

```mermaid
flowchart LR
    Viber["Viber chat turn"] --> Inject["Memory document · Added to the Viber's own chat turns"]
    Viber --> Context["get_context · On demand"]
    Context --> History["SQLite FTS5 · Saved messages and Continue references"]
    Context --> Trail["One quiet line per reply · Lookup count"]
    Trail --> TrailDetails["Select for lookup details"]
    Viber --> MarkdownReply["Reply · Structured Markdown, code controls, scrollable tables"]
```

```mermaid
flowchart LR
    Schedule["Update memory · Manual only, every 12 hours, every day … every week"] --> Due{"Due since the last run?"}
    Open["Vibestar opens"] --> Due
    Due -->|No| Wait["Timer waits for the due time"]
    Wait --> Due
    Due -->|Yes| Cycle["Memory cycle"]
    SyncButton["Sync memory · Bottom of the left sidebar"] --> Manual["Manual sync · Also consolidates every saved document"]
    Manual --> Cycle
    Cycle --> Used["Each Viber with new chat messages · One at a time"]
    Used --> Model["Memory model · Cheapest background-capable model unless chosen · Isolated read-only turn"]
    Model --> Document["Viber memory document · SQLite"]
    Model -->|All Vibers failed| Retry["Retry in one hour · Error dot on Sync memory"]
    Popover["Context ring · Memory tab"] -->|Edit and save| Document
    Document -->|Edited during a run| Keep["Your edit wins · Messages picked up next run"]
    Document --> Inject["Added to the Viber's next chat turns"]
```

```mermaid
flowchart TD
    Start["Vibestar Startup"] --> InspectActive["Inspect Active SQLite Paths\n(state/vibestar-v1.sqlite, wal, shm, journal)"]
    InspectActive --> VerifyActive["Verify regular files, no symlinks or hard links"]
    VerifyActive --> OpenActiveDB{"Inspect Active SQLite\n(state/vibestar-v1.sqlite)"}
    OpenActiveDB -- "Fresh database" --> SchemaZero["Create schema 0 in one transaction"]
    OpenActiveDB -- "Schema 0" --> CoreReady["Core Engine Ready"]
    OpenActiveDB -- "Incompatible schema" --> Stop["Report database path, migration records and SQLite user_version"]
    SchemaZero --> CoreReady
```

```mermaid
flowchart LR
    Startup["App Initial Load"] --> BootToast["Merged Initial Load Toast (WSL + Computer)"]
    Startup --> AutoStart["Auto-start Shared Computer"]
    TopBar["Top Bar · Computer Icon"] --> Panel["Computer Panel · Live setup checklist and current activity"]
    AutoStart --> Docker{"Docker reachable?"}
    Docker -->|No| StartDocker["Backend starts Docker in the background and waits for the engine"]
    StartDocker -->|Ready| Image
    StartDocker -->|Failed| Unavailable
    Docker -->|Yes| Image{"Current version under the reusable image tag?"}
    Image -->|No| Build["Build desktop image · Linux base, desktop packages, image export"]
    Build --> Cleanup["Remove superseded unused Shared Computer images"]
    Image -->|Yes| Cleanup
    Cleanup --> Verify{"Healthy guest boot and shared write probe?"}
    Verify -->|Yes| Desktop["XFCE desktop · Panel, Terminal, Files, Chromium on demand"]
    Desktop --> Reachable{"Viewer can reach the stream?"}
    Reachable -->|No| ViewerError["Viewer reports connection failure · Windows checks WSL loopback forwarding"]
    Reachable -->|Yes| View["noVNC live desktop in the Computer panel · Shared control, F6 returns focus"]
    View -->|Mouse and keyboard alongside Vibers| Desktop
    View --> Locks["Caps Lock and Num Lock follow the viewer keyboard"]
    View -->|Close viewer| Disconnect["Viewer connection closes · Viber runs and queue continue"]
    View -->|Unexpected disconnect| Reconnect["Retry the desktop stream · viewer authentication failure requires manual retry"]
    Agents["Vibers · CDP, xdotool, scrot and guest commands"] --> Desktop
    Agents -->|First browser open| Chromium["Start Chromium if needed · URL opens through browser policy"]
    Verify -->|No| Unavailable["Unavailable · startup error"]
    Panel --> Desktop
    Panel --> Pending{"Reset incomplete?"}
    Pending -->|Yes| Retry["Retry Reset · confirm cleanup"]
    Settings["General → Viber Workspaces"] --> AllowTalk["Allow Vibers to talk with each other · On by default"]
    Settings --> Permission["Permission · Full permission by default"]
    Settings --> DefaultModes["Default permissions · Auto-accept edits by default"]
    Settings --> MemorySettings["General → Memory · Enable memory, memory model, update interval"]
    AllowTalk --> Gate{"Sharing enabled?"}
    Gate -- "Off" --> Isolated["Private Viber Workspace Only"]
    Gate -- "On + Always ask" --> Prompt["Compact per-turn confirmation"]
    Gate -- "On + Full permission" --> Shared["Shared Computer Access"]
    Prompt -- "Allow for this turn" --> Shared
    Prompt -- "Keep isolated" --> Isolated
    Shared --> Wait["Wait for exclusive Shared Computer access"]
    Wait --> Verify
    Verify -->|Yes| Access{"Turn access"}
    Access -- "Read-only" --> SharedFiles["Read shared files"]
    Access -- "Workspace-write" --> Guest["Shared files, guest services, and Linux commands"]
    SharedFiles --> StartFolder{"Existing private files or linked repository?"}
    Guest --> StartFolder
    StartFolder -->|No| SharedStart["Start in the shared files"]
    StartFolder -->|Yes| PrivateStart["Start in the original workspace with shared files available"]
    Guest --> Boot{"Still on the verified guest boot?"}
    Boot -->|Yes| Desktop
    Boot -->|No| Reverify["End turn access · Start Shared Computer to verify again"]
    Guest --> Browser["Automate Chromium with its saved sign-ins"]
    Browser --> Handoff["Resume another Viber's project using shared files and the open preview"]
    Guest --> Preview["Local app preview stays open across Viber turns"]
    Preview --> Desktop
```

```mermaid
flowchart LR
    Open["Expanded dark sidebar · Search, Viber previews, workspace tools"] -->|Collapse or Ctrl+B| Rail["Collapsed dark sidebar · Search, 32 px vector avatars, bottom Settings"]
    Rail -->|Expand or Ctrl+B| Open
    Rail -->|Search| Focus["Restore sidebar width and focus search"] --> Open
    Rail -->|Select avatar| Chat["Viber chat"]
    Open --> SyncMemory["Sync memory · Bottom-right sidebar · Hidden while memory is off"]
    Rail --> SyncMemory
    SyncMemory -->|Running| Spin["Spinning icon"]
    SyncMemory -->|Last sync failed| Retry["Red dot · Click to retry"]
    Open -->|Select Viber| Chat
    Open -->|Settings| SettingsOverlay["Settings overlay"]
    Rail -->|Settings| SettingsOverlay
    SettingsOverlay -->|Click outside| CloseSettings["Save pending changes and close"]
    SettingsOverlay --> Connections["Connections"]
    Connections --> SourceControl["Source Control · GitHub sign-in"]
    Connections --> Repositories["Repositories"]
    Repositories -->|When populated| LocalRepos["Local repositories · Connected laptop checkouts"]
    Repositories -->|When populated| ManagedRepos["Managed clones · GitHub checkouts cloned by Vibestar"]
    Repositories --> AddRepo["Add repository · Keyboard picker"]
    AddRepo --> NewProject["New project · Optional private GitHub repository"]
    AddRepo --> LocalFolder["Local folder · Windows and WSL"]
    LocalFolder --> VerifyCheckout["Verify checkout · Select remotes and base branch"]
    VerifyCheckout -->|Connect| LocalRepos
    AddRepo --> GitUrl["Git URL"]
    AddRepo --> GitHubRepo["GitHub lookup · Clone or fork"]
    Connections --> AIProviders["AI Providers"]
    AIProviders --> ProviderSwitches["Provider sidebar · Connect and switch providers on or off"]
    ProviderSwitches -->|Configure Claude Code| ClaudeAuth["Claude authentication dialog"]
    ProviderSwitches -->|Select provider| ModelSwitches["Models pane · Search and toggle individual models or the whole list"]
    ProviderSwitches --> Picker["Viber model picker · Provider tabs and model list · Reasoning effort slider screen with Back"]
    ModelSwitches --> Picker
    Picker --> SelectionCheck{"Saved provider or model disabled?"}
    SelectionCheck -->|No| Send["Send with the saved model"]
    SelectionCheck -->|Yes| Choose["Keep chat and native session · On send or Continue, an info note in the chat asks for a new selection"]
    Choose -->|Re-enable or pick another model| Send
    Open -->|Create Viber| Create["Create Viber dialog · Live avatar preview and name"]
    Create --> Random["Random button below the Viber name · Refreshes the live avatar"]
    Create --> Avatar["Appearance tabs"]
    Avatar --> Shapes["Shapes · Blob, square, cloud, cat, flame, star, swatches and custom colors"]
    Avatar --> Face["Face · Mood with optional eyes, mouth and brows"]
    Avatar --> Accessories["Accessories · One optional accessory, none by default"]
    Avatar -->|Save appearance| Views["Same vector avatar in sidebar, chat header and profile"]
    Create -->|Click outside| CloseCreate{"Unsaved changes?"}
    CloseCreate -->|No| Open
    CloseCreate -->|Yes| Discard["Discard changes or keep editing"]
    Palette["Command palette"] -->|Avatar System| Showcase["Avatar showcase · Two heroes, mascot family, design system"]
    Open -->|Right click| Actions["Pin, rename, edit or delete"]
    Actions -->|Edit| Edit["Edit Viber dialog · Profile fields and live avatar preview"] --> Avatar
    Actions -->|Pin| Pinned["Pinned avatars below search"]
    Actions -->|Delete| DeleteConfirmation["Compact, centered delete confirmation · Cancel or Delete Viber"]
    DeleteConfirmation -->|Confirm| Maintenance{"Storage maintenance available?"}
    Maintenance -->|Busy| DeleteBlocked["Wait for blocking activity to finish"]
    Maintenance -->|Available| Cleanup["Remove owned workspaces and session logs"]
    Cleanup -->|Succeeded| Retire["Retire Viber · Cancel schedules and remove Team memberships"]
    Cleanup -->|Failed| RetryDelete["Show cleanup error · Retry deletion"]
    Pinned -->|Select avatar| Chat
    Chat --> Lookup{"Conversation lookup succeeded?"}
    Lookup -->|No| RetryLookup["Retry lookup"] --> Lookup
    Lookup -->|No existing conversation| Greeting["New Viber · Greeting, sidebar preview and timestamp"]
    Chat -->|Send| Pending["Message appears immediately · Waits if execution slots are occupied"]
    Chat --> ComposerPreview["Prompt · Live Markdown formatting"]
    Chat --> ComputerPanel["Computer panel · Restart and Take control icons · Active control indicator"]
    ComputerPanel --> WorkspaceSummary["Repository · Local checkout or Git worktree · Branch · PR, CI and issues"]
    WorkspaceSummary --> SourceActions["Changes · Diff · Source-control actions · Editor"]
    WorkspaceSummary -->|Git worktree| ReleaseWorktree["Release worktree · Clean worktrees also release after each turn"]
    WorkspaceSummary --> GitHubWatch["Watch GitHub · Schedule"]
    Chat -->|Turn fails| Failure["Red Failed label or restored draft · Plain inline error"]
```

```mermaid
flowchart LR
    Chat["Viber chat"] --> Provider["Codex · Claude Code · Antigravity"]
    Chat -->|"Type $ or /"| Picker["Skills · Enabled providers and conversation workspace"]
    Picker -->|"Select"| Chips["Removable skill chips"]
    Chips -->|"Send"| Provider
    Chips -->|"Sent"| SkillBadge["Skill badges in the conversation"]
    Chat --> OpenCode["OpenCode · Reminders"] --> Schedules
    Provider --> Skill["Read built-in scheduling skill"]
    Provider --> Tools["List, create, update or delete via native tools"]
    Tools --> Schedules["Viber schedules · SQLite"]
    Zone["Desktop time zone · WSL core, agent shells and Shared Computer follow it"] --> Schedules
    Schedules -->|Due| Runtime["Local scheduler · Select eligible occurrences"]
    Runtime -->|Reminder| Reminder["Independent delivery · Run history and notification saved together"] --> Chat
    Runtime -->|Instruction| Access{"Schedule access · chosen by the Viber in trigger"}
    Access -->|Read-only · default| Run["Isolated provider run with scoped browser tools"]
    Access -->|Workspace write · only if the Viber may write| Write["Run in the chat's workspace with the Viber's permission mode"]
    Write -->|Unapproved action or safety floor| Approval["Permission card in session or team chat · schedule shows Needs approval"]
    Approval -->|Allow| Write
    Approval -->|Deny, pause, timeout or app quit| Closed["Action denied · run fails closed"]
    Runtime -->|Previous run still running or awaiting approval| Skip["Skip firing"]
    Run --> Verified["Verify the exact saved target"]
    Verified -->|Result or meaningful change| Chat
    Run -->|Sign-in needed| Takeover["Chat sign-in card · opens the site in Shared Computer"]
    Takeover -->|Schedule unchanged| Destination["Reopen the initiating page with the displayed destination"]
    Takeover -->|Schedule changed| Stale["Request fresh sign-in"]
    Destination -->|Destination changed| Stale
    Destination -->|Continue after sign-in| Runtime
    Runtime -->|Sign-in requires page scripts or tab storage| Unsupported["Pause and report unsupported sign-in"]
    Schedules --> Panel["Computer panel · Name, cadence and next run in local time"]
```

```mermaid
flowchart LR
    Sidebar["Sidebar · Pinned Vibers / Vibers / Teams · right-click Pin / Edit / Delete"] --> Team["Team chat"]
    Create["Create / Edit Team"] --> Members["Select 2–8 active Vibers"]
    Members --> Team
    Team --> Send["Group message · multiple member mentions · reply"]
    Send --> History[("Shared message history")]
    Create --> Chief["Optional Chief of Staff · crown badge"]
    Send -- "nobody mentioned" --> Chief
    Chief --> Roster["Roster · member names and descriptions"]
    Roster -- "line starting with @member" --> Queue
    Queue["Each mentioned member · shared execution slots"] --> Runner["Existing agent runner"]
    Send --> Queue
    History --> Feed["Latest messages · load earlier on request"]
    Feed --> Team
    History --> Context["Team context · unseen messages · referenced reply"]
    Context -. "messages that did not fit" .-> Backlog[("Pending for a later turn")]
    Backlog --> Context
    Create --> Removal["Removed member · membership saved first · workspace cleanup retried"]
    Context --> Runner
    Runner <--> Threads[("Provider threads per team and Viber")]
    Runner <--> Computer["Shared Computer · concurrent Team replies · browser starts on demand"]
    Computer --> Tabs["Each reply researches in its own background tab"]
    Computer --> Input["Shared desktop commands wait during sign-in"]
    Runner --> Tools["Team transcript · built-in skills · scheduling tools"]
    Tools --> TeamSchedules["Team schedules in the member panel · updates in team chat"]
    Runner -->|Site requires sign-in| SignIn["Team chat sign-in card · user signs in on the site and resumes the reply"]
    Runner --> Response["Streamed response · reply to triggering message"]
    Response -- "recovered after restart" --> Interrupted["Assigned replies shown as interrupted · not started"]
    Response --> History
    Runner --> Activity["Header activity and member status"]
    Team --> Panel["Member panel · resizable · member opens Shared Computer"]
    Panel --> Models["Model per member · follows that Viber's own chat until picked here for this team"]
    Panel --> Schedules["Schedules dropdown · team schedules with owner"]
    Team --> Colors["Sender names and mentions in avatar colors · face added when colors match"]
```

```mermaid
flowchart LR
    Provider["Native session telemetry · Codex token usage · ACP usage_update · Claude Code last call usage"] --> Reading["Used tokens / effective window"]
    Provider -- "compaction or missing window" --> Cleared["Reading cleared until the provider reports again"]
    Reading -- "running turn · bound native session" --> Saved[("Latest reading per Viber, provider session and model")]
    Late["Late or other-session telemetry"] -. "ignored" .-> Saved
    Saved --> Ring["Title bar ring beside Computer · fills as context is used · green, amber at 60%, red at 85%"]
    Ring -- "click" --> Details["Details · percent used · used, left and window tokens · model · last updated"]
    Picker["Provider and model picker"] --> Ring
    Ring -- "other provider · other model · no reading" --> Empty["Empty grey ring · details say no reading yet"]
    Clear["/clear"] --> Fresh["Fresh sessions start without a reading"]
    Fresh --> Empty
```

```mermaid
flowchart LR
    Providers["AI Providers → Configure Claude Code"] --> Probe["Detect Claude Code version"]
    Probe --> API["Claude API key"]
    Probe --> Subscription["Claude Code subscription · shares the claude CLI login"]
    Subscription --> Picker
    API --> Picker["Choose a Claude model · top four first, Show more for the rest"]
    Picker --> CLI["Stream Viber turns through the installed CLI"]
    CLI --> Transcript
    CLI --> Stop["Stop sends an immediate interrupt"]
    Stop -->|Native transcript confirmed| Continue["Continue in the same session"]
    Stop -->|Session unavailable| NewMessage["Send a new message · original prompt stays editable"]
    CLI -->|Transcript not saved| Lost["Inline error · send a new message to start a fresh session in the same chat"]
    CLI -->|Fable Console credit error| Credits["Choose another model or open Claude Console Billing"]
    Probe --> Error["Installation diagnostic"]
    Transcript[("Vibestar-owned Claude transcript")] --> Removal["Remove with Viber or Team"]
    Clear["/clear"] --> Session["Start a fresh session"]
```

```mermaid
sequenceDiagram
    actor User
    participant Chat as Sending Viber chat
    participant Core as Core delegation
    participant Target as Other Viber's own chat

    User->>Chat: Ask the Viber to involve another Viber
    Note over Chat: Tool instruction: only delegate when the user asks · the model judges intent
    Chat->>Core: list_vibers · then delegate_to_viber with task and minimal context
    alt Self or unknown Viber, more than 3 per turn, or chat awaiting recovery
        Core-->>Chat: Rejected · nothing sent · no other Viber chosen
    else Same request again in this turn
        Core-->>Chat: Same delegation and outcome
    else Accepted
        Core->>Core: Record as queued in SQLite · checkout must belong to the sender
        Core-->>Chat: Delegation ID · queued · nothing waits inside the tool call
        opt wait_for_vibers with delegation IDs
            alt All already finished
                Core-->>Chat: Results at once
            else Still queued or running
                Core->>Core: Record the wait in SQLite
                Core-->>Chat: Suspended · the model ends its turn and frees its execution slot
                Note over Chat: Banner on the prompt box: "Waiting for Reviewer to return" with Stop waiting · the user can still send messages
            end
        end
        Note over Chat,Core: delegation_status returns status, reply and error for this chat's own delegations
        Note over Core: When any turn ends, a chat is cleared, maintenance ends or the core starts: queued user messages first, then the oldest queued Viber message per free Viber and idle sender checkout · busy or recovering targets keep it queued · a deleted target chat fails it
        Core->>Target: Normal message · "Sent by" label · its native thread · created if no chat yet
        Note over Target: Works in the sender's checkout, uncommitted changes included, also on Continue · the sender cannot start a turn there until it ends · its own permissions · cannot delegate again
        alt Replied
            Target-->>Core: Reply shown in its chat
        else Failed, or stopped from its chat
            Target-->>Core: Error or cancelled
            Core-->>Chat: Warning in the sender's chat if it or a Continue may have changed the checkout · stopping the sender alone never stops it
        end
        opt The sender waits and every awaited delegation finished
            Note over Core: After queued user messages · once the sender's chat and checkout are free
            Core->>Chat: New turn in its existing chat and native thread with every awaited reply or error as Markdown · labeled with the Vibers' names · delegation IDs only in the hidden framing · long replies shortened
            Chat-->>User: Continues the original task
        end
        Note over Chat,Core: Stop or /clear in the waiting chat ends the wait · the delegated work keeps running
    end
    Note over Core: After restart: queued messages stay queued · posted ones are never sent again · they keep a recorded reply, failure or stop, others interrupted · waits are kept and resume the sender, unless its suspended turn was interrupted and awaits the user's recovery choice
```

```mermaid
flowchart TD
    Picker["Composer · Permissions picker · locked while a turn runs"] --> Mode{"Effective mode, fixed when the turn starts<br/>chat or team send → Viber → Default permissions · unknown value → Supervised"}
    Mode --> Supervised["Supervised · ask before commands and edits<br/>Claude default · Codex workspace-write + review · Antigravity plan"]
    Mode --> Edits["Auto-accept edits · ask before other commands<br/>Claude acceptEdits · Codex workspace-write + review"]
    Mode --> Auto["Auto · provider approves routine actions, asks when unsure<br/>Claude auto · Codex on-request"]
    Mode --> Full["Full access · no prompts<br/>Claude bypassPermissions · Codex unrestricted sandbox"]
    Tool["Provider tool call · native payload only, never its title<br/>Claude · Codex · OpenCode · Antigravity · run_shell"] --> Floor{"Safety floor · fixed never-allow list, best effort<br/>sudo, su, doas, pkexec, run0 · recursive rm, chmod, chown of /, ~ or protected paths<br/>mkfs, wipefs, writes to devices · downloads piped into a shell or interpreter<br/>protected paths: credentials, agent config, shell startup files, host sockets, Vibestar data<br/>credential CLIs · docker/podman mounts or --privileged · crontab, systemctl --user enable, at<br/>edits outside the workspace or with unknown files · commands with no structured text<br/>commands it cannot parse or over 16 KiB"}
    Floor -->|Yes · allow once only| Card
    Floor -->|No| Allowed{"Mode, then session grants, then exact saved command + folder"}
    Allowed -->|Allowed| Run["Run in the command's folder"]
    Allowed -->|Needs approval| Card["Permission card · Waiting for approval"]
    Card -->|Allow once| Run
    Card -->|Allow for session · hidden for safety floor or truncated command| Run
    Card -->|Always allow · hidden for safety floor or truncated command| Run
    Card -->|Deny, Stop, turn end, app quit or provider withdraws| Denied["Denied"]
    Background["Read-only scheduled and utility runs · saved mode ignored"] -->|Workspace reads only · never prompts · anything else is denied| Denied
    Writable["Workspace-write schedules · Viber's saved mode and allowlist"] --> Floor
    Outside["Outside triggers · GitHub watch investigations"] -->|Clamped to Supervised| Floor
    Socket["Vibestar tool socket"] -->|Token minted per turn · other turns' or expired tokens rejected| Tools["Vibestar tools"]
```

```mermaid
flowchart TD
    Need["Viber needs an API key, token or password for a command<br/>request_secret · reason + env var name"] --> Name{"Uppercase name, not reserved<br/>PATH, HOME, NODE_OPTIONS, LD_*, GIT_*, VIBESTAR_* …"}
    Name -->|Rejected| Error["Tool error · no card"]
    Name -->|Valid| SecretCard["Secret card in the Viber chat, or team chat for Claude members · Waiting for a secret<br/>reason · env var · masked input · Provide · Deny"]
    SecretCard -->|Provide| Memory["Held in core memory for this turn only · never in chat, history, events or disk"]
    Memory --> Env["Set as the env var for run_shell and run_workspace_command"]
    Memory --> Mask["Masked as [REDACTED] in every command and provider output"]
    Memory --> Model["Viber sees only: provided · env var name"]
    SecretCard -->|Deny, Stop, turn end or app quit| Denied["Viber sees: denied · card removed"]
    Env --> End["Turn ends · value dropped · masking released"]
```
