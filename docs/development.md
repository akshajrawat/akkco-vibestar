# Development

## Environment

Use Node.js 22.12+ and npm 10+. The execution core runs on Linux, including WSL2;
Windows hosts the Electron GUI while Git, SQLite and providers remain in WSL.
Install Git, official `gh`, Bubblewrap, Python 3 and a C/C++ build toolchain.
Electron also needs the graphical/system libraries appropriate to your distribution.

On Ubuntu, the core build prerequisites can be installed with:

```bash
sudo apt install git gh bubblewrap build-essential python3 unzip
```

Electron library package names differ between Ubuntu releases; use your distribution's
GTK/NSS/GBM/audio runtime packages. Confirm that `bwrap` can create an unprivileged
namespace. Do not disable the application sandbox to work around missing host support.

Install official provider CLIs separately and authenticate through their supported
login flows. Discoverable models/efforts come from those CLIs, not hardcoded tier claims.
Unit/integration/security fixtures do not require logged-in providers.

For OpenCode, install the official CLI (v2 or newer) so `opencode acp` is available,
then run `opencode auth login` and select the OpenCode Go account. Vibestar detects the
binary, reads the exact model and effort controls from the ACP session, and never
substitutes another model. OpenCode V2 keeps credentials and conversation history in
one provider store, so detached instruction schedules are intentionally unavailable for
OpenCode until that store can be isolated. Use Codex, Claude Code, or Antigravity for scheduled
instructions.

OpenCode sandboxes and the security tests that `npm run verify` and the pre-push hook run
need Bubblewrap 0.11.0 or newer for temporary overlays. The Ubuntu
22.04 (0.6.1) and 24.04 (0.9.0) packages are too old; Ubuntu 26.04 packages 0.11.1. On
older releases, build the same pinned release that CI uses and put it first on `PATH`:

```bash
sudo apt install libcap-dev meson ninja-build pkg-config
curl -fLO https://github.com/containers/bubblewrap/releases/download/v0.11.1/bubblewrap-0.11.1.tar.xz
echo 'c1b7455a1283b1295879a46d5f001dfd088c0bb0f238abb5e128b3583a246f71  bubblewrap-0.11.1.tar.xz' | sha256sum --check
tar -xf bubblewrap-0.11.1.tar.xz
meson setup build bubblewrap-0.11.1 -Dtests=false -Dman=disabled
meson compile -C build
install -D build/bwrap "$HOME/.local/bin/bwrap"
```

Confirm that the `bwrap` on `PATH` accepts both overlay options and can create a sandbox
with an overlay of your home, where OpenCode keeps its state:

```bash
bwrap --version &&
  bwrap --help | grep -F -- '--overlay-src' &&
  bwrap --help | grep -F -- '--tmp-overlay' &&
  bwrap --unshare-pid --ro-bind / / --overlay-src "$HOME" --tmp-overlay /mnt true
```

On Ubuntu 23.10 and later, AppArmor restricts unprivileged user namespaces by default, and
the packaged Bubblewrap profile applies only to `/usr/bin/bwrap`. A self-built binary in
`~/.local/bin` then fails the last command with `setting up uid map: Permission denied`.
Add an AppArmor profile that grants `userns` to the installed path, or install the binary
at a path an existing profile covers. WSL2 does not apply this restriction by default.

The live smoke is opt-in and sends real prompts. Run it against a dedicated OpenCode home
so its test conversations stay out of your normal OpenCode store. Sign in there once,
then pass that home to the test:

```bash
export OPENCODE_LIVE_HOME="$HOME/.local/share/vibestar-opencode-smoke"
mkdir -p "$OPENCODE_LIVE_HOME"
HOME="$OPENCODE_LIVE_HOME" opencode auth login
OPENCODE_LIVE=1 npm run test:integration -- tests/integration/providers/opencode-live.test.ts
```

Install Claude Code 2.1.334 or newer in the Vibestar Core environment. Open
**Settings → Providers → Connect Claude Code** to start Anthropic’s native sign-in flow.
The installed CLI stores its own sign-in in a dedicated configuration directory
and serves Viber turns through its streaming CLI. Users authenticate and are billed by
Anthropic according to their own plan. See [Anthropic’s Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance#can-customers-offer-claude-code-in-their-products).

After signing in, run `npm run build` and `npm run test:claude:live` to check
streaming, a workspace edit, mediated shell access, and native session resume.

The native scheduling smoke test sends real Codex and Antigravity prompts. It uses
the signed-in profiles from your home directory or from `VIBESTAR_SCHEDULING_LIVE_HOME`
when set. The test runs with a disposable copy of the required provider state.

```bash
VIBESTAR_REAL_SCHEDULING=1 npm run test:integration -- tests/integration/providers/native-scheduling-live.test.ts
```

## Run the checkout

```bash
npm ci
npm run dev
```

The launcher builds the Node core and Electron entries, starts Vite on loopback port
1420 and opens Electron. Renderer changes use HMR. Backend/Electron changes rebuild
and restart the host after graceful core shutdown. Closing the desktop stops Vite.
For renderer-only work, `npm exec -- vite --host 127.0.0.1 --port 1420 --strictPort`
starts Vite without Electron. Operations that use the preload API require Electron.

For manual experiments, choose a separate absolute Linux data directory:

```bash
VIBESTAR_HOME=/tmp/vibestar-development npm run dev
```

Do not delete or repurpose your normal data root. The default is
`~/.akkco-vibestar`, with SQLite under `state`, owned repositories/worktrees,
redacted logs, artifacts, cache and runtime/helper state. Legacy root migration
is an explicit application choice and preserves backups and ownership checkpoints.

## Windows and WSL

When launched from WSL, development downloads/caches the matching official native
Windows Electron runtime using checksum-verified `@electron/get`. The current distro,
checkout core and Linux data root are passed through development-only configuration.
Windows Node is not required for that WSL launcher. Windows interoperability and
`unzip` are required. `VIBESTAR_DEV_HOST=linux npm run dev` selects the WSLg host for
diagnostics; it retains the documented compositor/frameless-window limitations.

For an installed native Windows host:

1. Make Node, Git, `gh`, Bubblewrap and providers available in the selected WSL distro.
2. Verify noninteractive Node startup from Windows, for example
   `wsl.exe --distribution Ubuntu --exec node --version`.
3. In Settings select the distro and an optional absolute Linux data directory.
4. Confirm the environment change. Vibestar prepares or updates its bundled helper automatically.
5. Keep execution repositories/data on the Linux filesystem.

The helper contains the built core and its locked Linux native dependencies. Build
hash/capability checks prevent unsupported mutations against a stale helper. Windows
keeps its small desktop configuration/profile locally; execution state remains in WSL.
The Windows host passes its configured time zone to the WSL helper at startup so local
schedule times, agent shells, and the Shared Computer follow the desktop. Restart Vibestar
after changing the Windows time zone.

The native Windows Shared Computer viewer needs Windows to reach the helper's WSL
loopback listener. On WSL2's default NAT networking, keep `localhostForwarding=true`
under `[wsl2]` in `%UserProfile%\.wslconfig`. If you change it, save your work and
restart WSL before reconnecting the viewer. Do not expose the desktop stream on a
public interface.

Startup progress appears at the bottom-right. Essential installation progress and failures appear even
with Necessary only notifications. Retry rechecks the runtime and installs only when needed. Settings
→ Execution → Runtime troubleshooting → Repair Runtime remains available for an explicit reinstall.
Finish active Viber runs, terminals and background work before changing or repairing the environment.
A selected custom helper path remains user-managed: update it yourself or clear that path to use the
bundled runtime. Node and the system build prerequisites must already be available in the distro.

Select the model and reasoning effort in the chat composer. The initial selection follows the
provider CLI default. Use a build with support for each provider whose native session metadata is
stored in the data root, including threads belonging to providers a chat no longer uses.

## Build and packaging

```bash
npm run build
npm start
npm run desktop:build
```

`build` typechecks, bundles `apps/core/main.ts` to `out/core/core.cjs`, bundles Electron
main/preload to `out/electron`, installs locked Node-native core dependencies and
builds the renderer to `out/desktop`. The renderer includes local fonts and their license notices.
The core's SQLite/PTY addons target Node, not Electron; do not rebuild them for Electron.
An explicit resource mapping preserves `out/core/node_modules` in Linux-built packages.
Native Windows builds install the helper's Linux dependencies through its locked manifest in WSL.

`desktop:build` creates a local Linux deb/unpacked app under ignored `out/release`.
From a Windows checkout, `npm run desktop:build:windows` builds NSIS. Linux cross-builds
may require Wine. Both commands create local installers with `--publish never`.

Never commit generated `out/`, coverage, local databases or test evidence.

## Contributor tooling

`npm ci` runs the guarded hook installer. It skips CI, production installs, `HUSKY=0`,
linked worktrees and source archives without a Git directory. It preserves an existing
`core.hooksPath` or ordinary custom hook set. Husky's generated `.husky/_` is ignored.

Pre-commit formats and lints staged files via lint-staged. Its default backup and partial
staging protection remain enabled. Pre-push runs `npm run verify`, which checks formatting
and lint, runs all test suites, and typechecks and builds the app.

See [Husky's documentation](https://typicode.github.io/husky/how-to.html) and
[lint-staged's documentation](https://github.com/lint-staged/lint-staged#readme)
for their local environment behavior. Contributor hooks do not replace application
publishing guards or CI. Do not alter a private hook policy just to install them.
