import { DesktopSize } from "./contracts";

export const sharedDirectory = "/home/viber/workspace";
export const desktopVersion = "9";
export const guestServiceCommand = "vibestar-service";
export const guestCommandTimeoutMs = 120_000;
export const desktopImageLabel = "dev.vibestar.desktop-image";
export const vncPasswordFile = "/home/viber/.vnc/password";
export const humanControlFile = "/tmp/vibestar-human-control";
export const vncPort = 5900;
export const websockifyPort = 6080;

export const desktopImageTag = (uid: number, gid: number) =>
  `vibestar-shared:desktop-${uid}-${gid}`;

// The build context is stdin. Only the managed workspace and saved Linux home are writable.
export const computerImage = (uid: number, gid: number) => `
FROM node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \\
    bash ca-certificates chromium curl dbus-x11 fonts-liberation gh git \\
    python3 python3-venv scrot socat thunar tini websockify x11-utils x11-xserver-utils \\
    x11vnc xauth xdotool xfce4 xfce4-session xfce4-terminal xfwm4 xvfb \\
    && rm -rf /var/lib/apt/lists/*
RUN if ! getent group ${gid} >/dev/null; then groupadd --gid ${gid} viber; fi \\
    && if ! getent passwd ${uid} >/dev/null; then useradd --uid ${uid} --gid ${gid} --home-dir /home/viber viber; fi \\
    && install -d -m 700 -o ${uid} -g ${gid} /home/viber ${sharedDirectory}
COPY --chmod=755 <<'EOF_DESKTOP' /usr/local/bin/vibestar-desktop
#!/bin/bash
set -eu
export DISPLAY=:0
export XDG_RUNTIME_DIR=/tmp/vibestar-runtime
install -d -m 700 "$XDG_RUNTIME_DIR"
# A replaced container can leave a Chromium lock for its old hostname.
# Clear it before this desktop starts any browser using the saved profile.
lock="$HOME/chromium/SingletonLock"
if [ -L "$lock" ]; then
  rm -- "$lock"
fi
install -d -m 700 "$HOME/.vnc"
# The password only protects the loopback VNC endpoint. A new one is generated on every boot.
password="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"
printf '%s' "$password" > "${vncPasswordFile}"
chmod 600 "${vncPasswordFile}"
x11vnc -storepasswd "$password" "$HOME/.vnc/passwd" >/dev/null 2>&1
chmod 600 "$HOME/.vnc/passwd"

Xvfb :0 -screen 0 ${DesktopSize.width}x${DesktopSize.height}x24 -s 0 -noreset -nolisten tcp &
display=$!
for attempt in {1..80}; do
  xdpyinfo >/dev/null 2>&1 && break
  kill -0 "$display"
  sleep .1
done
xdpyinfo >/dev/null
xsetroot -solid '#26364b'
xset s off -dpms >/dev/null 2>&1 || true

eval "$(dbus-launch --sh-syntax)"
xfce4-session &
session=$!

x11vnc -display :0 -localhost -forever -shared -repeat -rfbauth "$HOME/.vnc/passwd" \\
  -rfbport ${vncPort} -noipv6 -xkb -clip sync -desktop Vibestar >/tmp/vibestar-x11vnc.log 2>&1 &
vnc=$!
websockify 127.0.0.1:${websockifyPort} 127.0.0.1:${vncPort} >/tmp/vibestar-websockify.log 2>&1 &
proxy=$!

cleanup() {
  kill -TERM "$proxy" "$vnc" "$session" "$display" 2>/dev/null || true
  wait "$proxy" "$vnc" "$session" "$display" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

# Keep the shared desktop visually clean for every window and workspace.
prepare_desktop() {
  for workspace in 0 1 2 3; do
    backdrop="/backdrop/screen0/monitorscreen/workspace$workspace"
    xfconf-query -c xfce4-desktop -p "$backdrop/last-image" -s "" >/dev/null 2>&1 || true
    xfconf-query -c xfce4-desktop -p "$backdrop/color-style" -s 0 >/dev/null 2>&1 || true
    xfconf-query -c xfce4-desktop -p "$backdrop/rgba1" -n -t double -t double -t double -t double \\
      -s 0.15 -s 0.21 -s 0.29 -s 1 >/dev/null 2>&1 || true
  done
  xfconf-query -c xfce4-desktop -p /desktop-icons/style -n -t int -s 0 >/dev/null 2>&1 || true
  pkill -x xfdesktop >/dev/null 2>&1 || true
  sleep .2
  xfdesktop --disable-wm-check >/tmp/vibestar-xfdesktop.log 2>&1 &
}

prepared=0
# Desktop and streaming are ready only when the whole chain is accepting connections.
for attempt in {1..120}; do
  if pgrep -x xfwm4 >/dev/null 2>&1 && pgrep -x xfdesktop >/dev/null 2>&1; then
    if [ "$prepared" -eq 0 ]; then
      # Let the session finish writing its first-run defaults before overriding them.
      sleep .5
      prepare_desktop
      prepared=1
    fi

    if kill -0 "$vnc" "$proxy" 2>/dev/null &&
       (exec 3<>/dev/tcp/127.0.0.1/${websockifyPort}); then
      touch /tmp/vibestar-desktop-ready
      break
    fi
  fi
  sleep .25
done
test -f /tmp/vibestar-desktop-ready
wait -n "$display" "$session" "$vnc" "$proxy"
EOF_DESKTOP
COPY --chmod=755 <<'EOF_BROWSER' /usr/local/bin/vibestar-browser
#!/bin/sh
set -eu
foreground=0
if [ "\${1:-}" = "--foreground" ]; then
  foreground=1
  shift
fi
if [ "$#" -eq 0 ]; then
  set -- about:blank
fi
set -- chromium --disable-dev-shm-usage --no-first-run --no-default-browser-check \\
  --disable-sync --user-data-dir=/home/viber/chromium \\
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 "$@"

browser_ready() {
  curl -fsS --max-time 1 http://127.0.0.1:9222/json/version >/dev/null 2>&1
}

if [ "$foreground" -eq 1 ] || browser_ready; then
  exec "$@"
fi

# A browser reopened from a turn must outlive that turn's command process group.
setsid -f "$@" </dev/null >/tmp/vibestar-browser.log 2>&1
for attempt in $(seq 80); do
  if browser_ready; then
    exit 0
  fi
  sleep .1
done
cat /tmp/vibestar-browser.log >&2
exit 1
EOF_BROWSER
COPY --chmod=755 <<'EOF_XDOTOOL' /usr/local/bin/xdotool
#!/bin/sh
# Agents share the desktop with a person. Input pauses while a person takes control.
if [ -e "${humanControlFile}" ]; then
  echo "Shared Computer is under user control." >&2
  exit 75
fi
exec /usr/bin/xdotool "$@"
EOF_XDOTOOL
COPY --chmod=755 <<'EOF_SERVICE' /usr/local/bin/${guestServiceCommand}
#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, open, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const start = async () => {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    throw new Error("Usage: ${guestServiceCommand} COMMAND [ARG...]");
  }

  const directory = await mkdtemp(join(tmpdir(), "vibestar-service-"));
  const log = join(directory, "output.log");
  try {
    const output = await open(log, "wx", 0o600);
    try {
      const service = spawn(command, args, {
        detached: true,
        stdio: ["ignore", output.fd, output.fd],
      });
      await once(service, "spawn");
      service.unref();
      console.log(JSON.stringify({ pid: service.pid, log }));
    } finally {
      await output.close();
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
};

start().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
EOF_SERVICE
COPY --chmod=755 <<'EOF_EXEC' /usr/local/bin/vibestar-exec
#!/usr/bin/env node
const { spawn } = require("node:child_process");
const child = spawn("/bin/bash", ["-c", process.argv[2]], {
  detached: true,
  stdio: ["ignore", "inherit", "inherit"],
});

let finished = false;
const finish = (code) => {
  if (finished) {
    return;
  }

  finished = true;
  clearTimeout(timer);
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") {
        throw error;
      }
    }
  }

  process.stdin.destroy();
  process.exitCode = code;
};

const timer = setTimeout(() => finish(124), ${guestCommandTimeoutMs});
// The host keeps stdin open for the lifetime of the HTTP request.
process.stdin.on("end", () => finish(130));
process.stdin.resume();
child.on("exit", (code) => finish(code ?? 1));
child.on("error", (error) => {
  console.error(error.message);
  finish(126);
});
EOF_EXEC
USER ${uid}:${gid}
ENV HOME=/home/viber DISPLAY=:0 BROWSER=/usr/local/bin/vibestar-browser LC_ALL=C.UTF-8
WORKDIR ${sharedDirectory}
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/vibestar-desktop"]
LABEL ${desktopImageLabel}="${uid}-${gid}" dev.vibestar.desktop="${desktopVersion}"
`;
