import { spawn } from "node:child_process";
import { realpath, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";

import { AdeError } from "../../domain";
import { credentialKey, maskSecretValues, StreamRedactor } from "../output/stream-redactor";
import { OutputBudget } from "../output/bounded-output";

export interface ProcessInputProtocol {
  stdoutFormat?: "jsonl";
  start: (send: (message: unknown) => void, end: () => void) => void;
  validate?: (line: string) => void;
  receive: (line: string) => void;
  cancel?: (send: (message: unknown) => void) => void;
  /** Time for protocol cancellation before falling back to a process signal. */
  cancelGraceMs?: number;
  receiveCancellation?: (line: string, send: (message: unknown) => void) => void;
  validateExit?: (output: ProcessOutput) => void;
}

export interface ProcessRequest {
  rawStdoutForIntegrity?: boolean;
  gitEnvironment?: boolean;
  gitIndexFile?: string;
  program: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  inputProtocol?: ProcessInputProtocol;
  timeoutMs?: number;
  deadline?: number;
  progressLines?: boolean;
  wslInterop?: boolean;
  signal?: AbortSignal;
  onLine?: (stream: "stdout" | "stderr", line: string) => void;
  beforeSpawn?: () => void;
  onSpawn?: (pid: number, identity: string) => void;
}

interface ProcessOutput {
  code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  stdout_truncated?: boolean;
  stderr_truncated?: boolean;
}

export const redact = (text: string) => {
  const redactor = new StreamRedactor();
  return redactor.push(maskSecretValues(text)) + redactor.finish(true);
};

const redactJsonLine = (line: string) => {
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    throw new AdeError("provider_output", "Provider emitted an invalid JSON frame.");
  }

  const sanitize = (value: unknown, structured = false, sensitive = false): unknown => {
    if (typeof value === "string") {
      return sensitive ? "[REDACTED]" : redact(value);
    }

    if (Array.isArray(value)) {
      return value.map((entry) => sanitize(entry, structured, sensitive));
    }

    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => {
          const credential = credentialKey.test(key);
          return [
            redact(key),
            credential && !structured
              ? "[REDACTED]"
              : sanitize(
                  entry,
                  structured || (value === frame && key === "structured_output"),
                  sensitive || credential,
                ),
          ];
        }),
      );
    }

    return value;
  };

  return JSON.stringify(sanitize(frame));
};

const copyEnvironment = (env: NodeJS.ProcessEnv, keys: string[]) => {
  for (const k of keys) {
    if (process.env[k]) {
      env[k] = process.env[k];
    }
  }

  return env;
};

/**
 * The environment for providers and the commands they run. Host session sockets (SSH agent,
 * D-Bus, display servers, and the runtime directory that holds them) are left out as defence in
 * depth: commands run on the host and could still reach those sockets by path, which the
 * permission safety floor guards.
 */
export const cleanEnvironment = () => {
  const env = copyEnvironment({}, [
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
    "WSL_DISTRO_NAME",
    "TERM",
  ]);

  env.PATH = `${homedir()}/.local/bin:${env.PATH || "/usr/local/bin:/usr/bin:/bin"}`;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
};

/** The clean environment plus the desktop session, for programs the user opens directly. */
export const desktopEnvironment = () =>
  copyEnvironment(cleanEnvironment(), [
    "XDG_RUNTIME_DIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
  ]);

export const processIdentity = async (pid: number) => {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  } catch {
    return "";
  }
};

export const terminateGroup = (pid: number, signal: NodeJS.Signals = "SIGINT") => {
  try {
    process.kill(-pid, signal);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
      throw e;
    }
  }
};

export const execute = async (r: ProcessRequest): Promise<ProcessOutput> => {
  if (
    !r.program ||
    r.program.startsWith("-") ||
    r.program.includes("\0") ||
    r.args.some((a) => a.includes("\0"))
  ) {
    throw new AdeError("invalid_input", "Invalid executable or argv");
  }

  const checkDispatch = (now = Date.now()) => {
    if (r.signal?.aborted) {
      throw new AdeError("cancelled", "Run cancelled");
    }

    if (r.deadline !== undefined && now >= r.deadline) {
      throw new AdeError(
        "timeout",
        "The shared execution deadline expired before provider dispatch.",
      );
    }
  };

  checkDispatch();
  const cwd = await realpath(r.cwd);
  checkDispatch();

  return new Promise((resolve, reject) => {
    const extraEnv = Object.fromEntries(
      Object.entries(r.env ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );

    const options = {
      cwd,
      env: {
        ...cleanEnvironment(),
        ...extraEnv,
        ...(r.gitEnvironment
          ? {
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_SYSTEM: "/dev/null",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_NO_LAZY_FETCH: "1",
              GIT_NO_REPLACE_OBJECTS: "1",
              GIT_ATTR_NOSYSTEM: "1",
            }
          : {}),
        ...(r.gitEnvironment && r.gitIndexFile ? { GIT_INDEX_FILE: r.gitIndexFile } : {}),
        ...(r.wslInterop && process.env.WSL_INTEROP
          ? { WSL_INTEROP: process.env.WSL_INTEROP }
          : {}),
        GIT_TERMINAL_PROMPT: "0",
      },
      shell: false,
      detached: process.platform !== "win32",
      stdio: "pipe",
    } as const;

    r.beforeSpawn?.();
    const start = Date.now();
    checkDispatch(start);
    const child = spawn(r.program, r.args, options);

    let settled = false;
    let aborted: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let stdout = "";
    let stderr = "";
    const truncated = { stdout: false, stderr: false };
    const buffers = { stdout: "", stderr: "" };

    const decoders = {
      stdout: new StringDecoder("utf8"),
      stderr: new StringDecoder("utf8"),
    };

    const integrityDecoder = r.rawStdoutForIntegrity
      ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      : null;

    let integrityBytes = 0;
    const cap = 32 * 1024 * 1024;
    const outputBudget = new OutputBudget();

    const awaitingCancellation = () => graceTimer !== undefined && killTimer === undefined;

    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
    const jsonStdout = r.inputProtocol?.stdoutFormat === "jsonl";

    const plainRedactors = {
      stdout: jsonStdout ? undefined : new StreamRedactor(),
      stderr: new StreamRedactor(),
    };

    const line = (stream: "stdout" | "stderr", value: string) => {
      try {
        const safe =
          stream === "stdout" && jsonStdout ? redactJsonLine(value) : maskSecretValues(value);

        if (!aborted) {
          if (stream === "stdout") {
            r.inputProtocol?.validate?.(safe);
          }

          r.onLine?.(stream, safe);
        }

        if (stream === "stdout") {
          if (!aborted) {
            r.inputProtocol?.receive(safe);
          } else if (awaitingCancellation()) {
            r.inputProtocol?.receiveCancellation?.(safe, send);
          }
        }
      } catch (e) {
        aborted ||= e instanceof Error ? e : new Error(String(e));
        if (child.pid) {
          terminateGroup(child.pid, "SIGKILL");
        }
      }
    };

    const consume = (stream: "stdout" | "stderr", chunk: Buffer) => {
      if (aborted && (stream !== "stdout" || !awaitingCancellation())) {
        return;
      }

      try {
        outputBudget.consume(chunk);
      } catch (error) {
        aborted ||= error as Error;
        if (child.pid) {
          terminateGroup(child.pid, "SIGKILL");
        }

        return;
      }

      let text: string;
      try {
        text =
          stream === "stdout" && integrityDecoder
            ? integrityDecoder.decode(chunk, { stream: true })
            : decoders[stream].write(chunk);
      } catch {
        aborted ||= new AdeError(
          "integrity_encoding",
          "Integrity identifiers contain unsupported non-UTF-8 bytes",
        );

        if (child.pid) {
          terminateGroup(child.pid, "SIGKILL");
        }

        return;
      }

      if (stream === "stdout" && integrityDecoder) {
        integrityBytes += chunk.length;
      }

      if (stream === "stdout") {
        truncated.stdout ||= stdout.length + text.length > cap;
        stdout += text.slice(0, Math.max(0, cap - stdout.length));
      } else {
        truncated.stderr ||= stderr.length + text.length > cap;
        stderr += text.slice(0, Math.max(0, cap - stderr.length));
      }

      if (r.rawStdoutForIntegrity && (truncated.stdout || integrityBytes > cap)) {
        aborted ||= new AdeError("output_limit", "Integrity output exceeded the capture limit");
        if (child.pid) {
          terminateGroup(child.pid, "SIGKILL");
        }

        return;
      }

      if (r.rawStdoutForIntegrity && stream === "stdout" && !r.onLine) {
        return;
      }

      buffers[stream] += plainRedactors[stream]?.push(text) ?? text;
      if (buffers[stream].length > 2 * 1024 * 1024) {
        aborted ||= new AdeError("output_limit", "Provider emitted a line larger than 2 MiB");
        if (child.pid) {
          terminateGroup(child.pid, "SIGKILL");
        }

        return;
      }

      let i;
      while (
        (!aborted || awaitingCancellation()) &&
        (i = r.progressLines ? buffers[stream].search(/[\r\n]/) : buffers[stream].indexOf("\n")) >=
          0
      ) {
        line(stream, buffers[stream].slice(0, i).replace(/\r$/, ""));
        buffers[stream] = buffers[stream].slice(i + 1);
      }
    };

    const interrupt = (error: Error) => {
      if (settled || killTimer) {
        return;
      }

      aborted ||= error;
      if (child.pid) {
        terminateGroup(child.pid);

        killTimer = setTimeout(() => {
          if (child.pid) {
            terminateGroup(child.pid, "SIGKILL");
          }
        }, 3000);

        killTimer.unref();
      }
    };

    const abort = () => {
      if (settled || aborted) {
        return;
      }

      let cancelSent = false;
      if (r.inputProtocol?.cancel && child.pid) {
        try {
          r.inputProtocol.cancel((message) => {
            try {
              send(message);
              cancelSent = true;
            } catch {
              // Ignore stdin write error on abort
            }
          });
        } catch {
          // Ignore protocol cancel failure on abort
        }
      }

      const cancelError = new AdeError("cancelled", "Run cancelled");
      if (cancelSent && child.pid) {
        aborted = cancelError;

        graceTimer = setTimeout(() => {
          if (!settled && child.pid) {
            interrupt(cancelError);
          }
        }, r.inputProtocol?.cancelGraceMs ?? 500);

        graceTimer.unref();
      } else {
        interrupt(cancelError);
      }
    };

    r.signal?.addEventListener("abort", abort, { once: true });

    const timeout = r.deadline === undefined ? (r.timeoutMs ?? 120000) : r.deadline - Date.now();

    const timer = setTimeout(() => {
      interrupt(
        new AdeError(
          "timeout",
          r.deadline === undefined
            ? `Run exceeded ${timeout / 1000}s timeout`
            : "Run exceeded the shared execution deadline.",
        ),
      );
    }, timeout);

    timer.unref();

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
      }

      if (graceTimer) {
        clearTimeout(graceTimer);
      }

      r.signal?.removeEventListener("abort", abort);
    };

    child.on("spawn", () => {
      if (child.pid) {
        void processIdentity(child.pid)
          .then((identity) => {
            if (!settled && child.pid) {
              r.onSpawn?.(child.pid, identity);
            }
          })
          .catch((error: unknown) =>
            interrupt(error instanceof Error ? error : new Error(String(error))),
          );
      }

      if (r.signal?.aborted) {
        abort();
      }
    });

    child.on("error", (e) => {
      cleanup();
      reject(new AdeError("process_start", `Cannot start ${r.program}: ${e.message}`));
    });

    child.stdout.on("data", (c: Buffer) => consume("stdout", c));
    child.stderr.on("data", (c: Buffer) => consume("stderr", c));
    child.stdin.on("error", () => {});
    if (r.inputProtocol) {
      try {
        r.inputProtocol.start(
          (message) => {
            if (!aborted) {
              send(message);
            }
          },
          () => child.stdin.end(),
        );
      } catch (error) {
        interrupt(error instanceof Error ? error : new Error(String(error)));
      }
    } else {
      child.stdin.end(r.input);
    }

    child.on("close", (code) => {
      for (const stream of ["stdout", "stderr"] as const) {
        let remaining = "";
        try {
          remaining =
            stream === "stdout" && integrityDecoder
              ? integrityDecoder.decode()
              : decoders[stream].end();
        } catch {
          aborted ||= new AdeError(
            "integrity_encoding",
            "Integrity identifiers contain unsupported non-UTF-8 bytes",
          );
        }

        const redactor = plainRedactors[stream];
        buffers[stream] += redactor ? redactor.push(remaining) + redactor.finish(true) : remaining;
        if (stream === "stdout") {
          stdout += remaining;
        } else {
          stderr += remaining;
        }

        if (buffers[stream]) {
          line(stream, buffers[stream]);
        }
      }

      cleanup();
      if (child.pid) {
        terminateGroup(child.pid, "SIGKILL");
      }

      if (aborted) {
        reject(aborted);
        return;
      }

      try {
        if (jsonStdout && truncated.stdout) {
          stdout = stdout.slice(0, stdout.lastIndexOf("\n") + 1);
        }

        const output = {
          code: code ?? -1,
          stdout: r.rawStdoutForIntegrity
            ? stdout
            : jsonStdout
              ? stdout.replace(/[^\r\n]+/g, redactJsonLine)
              : redact(stdout),
          stderr: redact(stderr),
          duration_ms: Date.now() - start,
          ...(truncated.stdout ? { stdout_truncated: true } : {}),
          ...(truncated.stderr ? { stderr_truncated: true } : {}),
        };

        r.inputProtocol?.validateExit?.(output);
        resolve(output);
      } catch (error) {
        reject(error);
      }
    });
  });
};

export const capture = (program: string, args: string[], cwd: string, signal?: AbortSignal) =>
  execute({ program, args, cwd, signal });

export const checked = async (
  program: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
) => {
  const o = await capture(program, args, cwd, signal);
  if (o.code !== 0) {
    throw new AdeError("command_failed", `${program} exited ${o.code}: ${o.stderr.slice(-6000)}`, {
      program,
      code: o.code,
    });
  }

  return o.stdout.trim();
};
