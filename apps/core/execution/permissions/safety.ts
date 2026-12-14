import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { sqliteFilePaths, VIBESTAR_DB_NAME } from "../../storage/contracts";
import { viberSnapshotKeyPath } from "../../storage/viber-snapshots";
import { inside } from "../../workspace/paths";
import type { PermissionToolKind } from "./contracts";
import { dynamicValue, parseShell, type SimpleCommand } from "./shell";

interface SafetyCheckInput {
  kind: PermissionToolKind;
  tool: string;
  command?: string;
  cwd: string;
  paths: string[];
  workspaceRoots: string[];
  vibestarRoot: string;
}

/**
 * Expands `~`, `~/path`, `~+` (the current directory), and `$HOME`. Another user's `~name` is
 * judged as if it were this user's home, since the same files are sensitive there.
 */
const expandUserHome = (targetPath: string, home: string, cwd: string) => {
  const tilde = /^~([^/]*)(?:\/(.*))?$/s.exec(targetPath);
  if (tilde) {
    return join(tilde[1] === "+" ? cwd : home, tilde[2] ?? "");
  }

  const variable = /^\$(?:HOME|\{HOME\})(?:\/(.*))?$/s.exec(targetPath);
  return variable ? join(home, variable[1] ?? "") : targetPath;
};

/**
 * Resolves a path through existing symlinks, including dangling ones, so a link inside the
 * workspace that points outside it is judged by its target. Missing trailing segments are kept.
 */
export const resolveCanonicalPath = async (
  cwd: string,
  targetPath: string,
  home = homedir(),
  depth = 0,
): Promise<string> => {
  const expanded = expandUserHome(targetPath, home, cwd);
  const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);

  let current = candidate;
  const suffix: string[] = [];

  while (true) {
    try {
      const entry = await lstat(current);

      const actual =
        entry.isSymbolicLink() && depth < 40
          ? await resolveCanonicalPath(dirname(current), await readlink(current), home, depth + 1)
          : await realpath(current);

      return join(actual, ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return candidate;
      }

      const parent = dirname(current);
      if (parent === current) {
        return candidate;
      }

      suffix.push(basename(current));
      current = parent;
    }
  }
};

/** Both the given and the canonical form of each path. */
const withCanonical = async (paths: string[]) => {
  const canonical = await Promise.all(paths.map((path) => realpath(path).catch(() => path)));
  return [...new Set([...paths.map((path) => resolve(path)), ...canonical])];
};

/** Credentials, agent configuration, and startup files, relative to the home directory. */
const protectedHomeEntries = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".config/gh",
  ".git-credentials",
  ".netrc",
  ".docker",
  ".kube",
  ".claude",
  ".claude.json",
  ".codex",
  ".gemini",
  ".config/opencode",
  ".local/share/opencode",
  ".config/akkco-vibestar",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".gitconfig",
  ".config/git",
  ".config/autostart",
  ".config/systemd/user",
  ".local/bin",
];

/** Matches a protected entry inside a path that cannot be resolved before the command runs. */
const protectedNamePattern = new RegExp(
  `/(?:${protectedHomeEntries.map((entry) => entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:/|$)`,
);

interface Floor {
  home: string;
  homes: string[];
  protectedPaths: string[];
  /** Directories holding native tool tokens; see `openNativeTools`. */
  toolCaches: string[];
  workspaceRoots: string[];
  commands: number;
  resolved: Map<string, Promise<string>>;
}

const isWithinAny = (target: string, roots: string[]) =>
  roots.some((root) => target === root || inside(root, target));

const isProtected = (path: string, floor: Floor) =>
  isWithinAny(path, floor.protectedPaths) ||
  floor.toolCaches.some(
    (cache) => inside(cache, path) && relative(cache, path).startsWith("native-tool-"),
  );

const createFloor = async (input: SafetyCheckInput, cwd: string, home: string): Promise<Floor> => {
  const homes = await withCanonical([home]);

  const raw = [
    ...homes.flatMap((entry) => protectedHomeEntries.map((name) => join(entry, name))),
    "/var/run/docker.sock",
    "/run/docker.sock",
  ];

  const uid = process.getuid?.();
  if (uid !== undefined) {
    raw.push(`/run/user/${uid}`);
  }

  if (input.vibestarRoot) {
    const stateDir = join(input.vibestarRoot, "state");
    const dbPath = join(stateDir, VIBESTAR_DB_NAME);
    raw.push(stateDir, ...sqliteFilePaths(dbPath), viberSnapshotKeyPath(dbPath));
  }

  return {
    home,
    homes,
    protectedPaths: await withCanonical(raw),
    toolCaches: input.vibestarRoot ? await withCanonical([join(input.vibestarRoot, "cache")]) : [],
    workspaceRoots: await withCanonical(input.workspaceRoots.length ? input.workspaceRoots : [cwd]),
    commands: 0,
    resolved: new Map(),
  };
};

/** Limits that keep inspection fast; anything beyond them needs explicit approval. */
const maxCommandLength = 16 * 1024;
const maxCommands = 512;
const maxScriptNesting = 8;

const privilegeElevators = new Set(["sudo", "su", "doas", "pkexec", "run0"]);

export const shellInterpreters = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "mksh",
  "ash",
  "fish",
]);

const isInterpreter = (name: string) =>
  shellInterpreters.has(name) ||
  name === "source" ||
  name === "." ||
  /^(?:python[0-9.]*|perl|ruby|node|nodejs|php[0-9.]*|bun|deno)$/.test(name);

const downloaders = new Set(["curl", "wget"]);

/** Programs that run their remaining arguments as another command. */
const wrappers = new Set([
  "builtin",
  "chroot",
  "command",
  "coproc",
  "env",
  "exec",
  "find",
  "flock",
  "ionice",
  "nice",
  "nohup",
  "setsid",
  "stdbuf",
  "strace",
  "taskset",
  "time",
  "timeout",
  "unshare",
  "watch",
  "xargs",
]);

const shellKeywords = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);

const searchTools = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);

/** The command's argv after leading keywords and variable assignments. */
const programArgs = (words: string[]) => {
  const start = words.findIndex(
    (word) => !shellKeywords.has(word) && !/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word),
  );

  return start < 0 ? [] : words.slice(start);
};

/** The argv itself and, for wrappers such as `env` or `timeout`, every argv it may run. */
const invocations = (argv: string[]) => {
  const name = basename(argv[0]!);
  if (!wrappers.has(name) || (name === "command" && /^-[a-zA-Z]*[vV]/.test(argv[1] ?? ""))) {
    return [argv];
  }

  return [
    argv,
    ...argv.flatMap((word, index) =>
      index > 0 && !word.startsWith("-") && !word.includes("=") ? [argv.slice(index)] : [],
    ),
  ];
};

/** Index of a search tool's pattern argument, which is text rather than a path. */
const searchPatternIndex = (args: string[]) =>
  args.some((arg) => /^-[A-Za-z]*[ef]$|^--(?:regexp|file)(?:=|$)/.test(arg))
    ? -1
    : args.findIndex((arg) => !arg.startsWith("-"));

/** Path-like parts of a word: the word, an option or assignment value, and `a:b` mount parts. */
const pathCandidates = (word: string) => {
  const values = word.startsWith("--")
    ? word.includes("=")
      ? [word.slice(word.indexOf("=") + 1)]
      : []
    : word.startsWith("-")
      ? [word.slice(2)]
      : /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
        ? [word, word.slice(word.indexOf("=") + 1)]
        : [word];

  return values
    .flatMap((value) => (/\s/.test(value) || !value.includes(":") ? [value] : value.split(":")))
    .filter(Boolean);
};

/** The words of an argv that may name files; a search tool's pattern is skipped. */
const pathOperands = (argv: string[]) => {
  const args = argv.slice(1);
  const pattern = searchTools.has(basename(argv[0] ?? "")) ? searchPatternIndex(args) : -1;
  return args.flatMap((arg, index) => (index === pattern ? [] : pathCandidates(arg)));
};

/** Resolves a word to a canonical path, or undefined when it is only known at run time. */
const resolveWord = (word: string, cwd: string | null, floor: Floor) => {
  if (word.includes(dynamicValue) || word.startsWith("~-") || (word.startsWith("~+") && !cwd)) {
    return undefined;
  }

  const expanded = expandUserHome(word, floor.home, cwd ?? "/");
  if (!isAbsolute(expanded) && cwd === null) {
    return undefined;
  }

  // A glob is judged by the directory it expands in.
  const segments = expanded.split(sep);
  const glob = segments.findIndex((segment) => /[*?[]/.test(segment));

  const literal =
    glob < 0 ? expanded : segments.slice(0, glob).join(sep) || (isAbsolute(expanded) ? sep : ".");

  const key = `${cwd}\0${literal}`;
  let path = floor.resolved.get(key);
  if (!path) {
    path = resolveCanonicalPath(cwd ?? "/", literal, floor.home);
    floor.resolved.set(key, path);
  }

  return path;
};

const referencesProtected = async (word: string, cwd: string | null, floor: Floor) => {
  const path = await resolveWord(word, cwd, floor);
  return path === undefined ? protectedNamePattern.test(word) : isProtected(path, floor);
};

/** True when recursing into `word` reaches root, home, or a protected path; unknown fails closed. */
const reachesHomeOrProtected = async (word: string, cwd: string | null, floor: Floor) => {
  const path = await resolveWord(word, cwd, floor);
  return (
    path === undefined ||
    floor.homes.some((home) => home === path || inside(path, home)) ||
    floor.protectedPaths.some((entry) => inside(path, entry)) ||
    isProtected(path, floor)
  );
};

const harmlessDevices = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

const writesDevice = (target: string, cwd: string | null) => {
  if (target.includes(dynamicValue)) {
    return false;
  }

  const path = resolve(cwd ?? "/", target);
  return path.startsWith("/dev/") && !harmlessDevices.has(path) && !/^\/dev\/fd\/\d+$/.test(path);
};

const writeRedirects = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

/** The first argument of a git command that is not a global option or its value. */
const gitSubcommand = (args: string[]) => {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(arg)) {
      index++;
    } else if (!arg.startsWith("-")) {
      return arg;
    }
  }

  return undefined;
};

const recursiveFlag = (args: string[], letters: RegExp, long: string) => {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some(
    (arg) => arg === long || (/^-[A-Za-z]+$/.test(arg) && letters.test(arg)),
  );
};

/** Roots a recursive reader, archiver, or copier walks, or undefined when it is not recursive. */
const recursiveRoots = (name: string, argv: string[]) => {
  const args = argv.slice(1);
  if (name === "find") {
    const start = args.findIndex((arg) => !/^-(?:[HLP]|O\d|D)$/.test(arg));
    const roots = start < 0 ? [] : args.slice(start);
    const end = roots.findIndex((arg) => /^[-(!]/.test(arg));
    const operands = end < 0 ? roots : roots.slice(0, end);
    return operands.length ? operands : ["."];
  }

  const recursive =
    ["rg", "ag", "tar", "rsync"].includes(name) ||
    (["grep", "egrep", "fgrep", "zip"].includes(name) &&
      recursiveFlag(args, /[rR]/, "--recursive")) ||
    (["cp", "scp"].includes(name) && recursiveFlag(args, /[rRa]/, "--recursive"));

  if (!recursive) {
    return undefined;
  }

  const operands = pathOperands(argv);
  return operands.length || !searchTools.has(name) ? operands : ["."];
};

const credentialCommand = (name: string, args: string[]) => {
  const words = args.filter((arg) => !arg.startsWith("-"));
  return (
    name === "secret-tool" ||
    name === "pass" ||
    name === "op" ||
    (name === "gh" && words[0] === "auth" && words[1] === "token") ||
    (/^gpg2?$/.test(name) && args.some((arg) => arg.startsWith("--export-secret"))) ||
    (name === "git" && gitSubcommand(args)?.startsWith("credential") === true)
  );
};

const privilegedContainer = (name: string, args: string[]) => {
  if (name !== "docker" && name !== "podman") {
    return false;
  }

  const words = args.filter((arg) => !arg.startsWith("-"));
  const action = words[0] === "container" ? words[1] : words[0];
  return (
    ["run", "exec", "create"].includes(action ?? "") &&
    args.some((arg) => /^(?:-v|--volume|--mount|--privileged)(?:=|$)|^-v./.test(arg))
  );
};

const persistentJob = (name: string, args: string[]) =>
  (name === "crontab" && !(args.length && args.every((arg) => arg === "-l"))) ||
  (name === "systemctl" &&
    args.includes("--user") &&
    args.some((arg) => ["enable", "reenable", "link"].includes(arg))) ||
  name === "at" ||
  name === "batch";

/** Scripts a shell receives inline: `-c` text, `<<<` strings, and heredoc bodies. */
const shellScripts = (args: string[], command: SimpleCommand) => {
  const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
  const inline = flag < 0 ? undefined : args.slice(flag + 1).find((arg) => !arg.startsWith("-"));
  return [
    ...(inline === undefined ? [] : [inline]),
    ...command.redirects
      .filter(({ op }) => op === "<<<" || op === "<<" || op === "<<-")
      .map(({ target }) => target),
  ];
};

interface CommandContext {
  cwd: string | null;
  downloaded: boolean;
  depth: number;
}

/** Checks one argv against the fixed never-allow list. */
const checkArgv = async (
  argv: string[],
  command: SimpleCommand,
  context: CommandContext,
  floor: Floor,
): Promise<string | undefined> => {
  const name = basename(argv[0]!);
  const args = argv.slice(1);

  if (privilegeElevators.has(name)) {
    return "Command elevates privileges with sudo, su, doas, pkexec, or run0.";
  }

  if (/^mkfs(?:\..+)?$/.test(name) || name === "wipefs") {
    return "Command formats or wipes a disk.";
  }

  if (
    name === "dd" &&
    args.some((arg) => arg.startsWith("of=") && writesDevice(arg.slice(3), context.cwd))
  ) {
    return "Command writes directly to a device.";
  }

  if (name === "rm" && args.includes("--no-preserve-root")) {
    return "Command deletes recursively from the filesystem root.";
  }

  const recursiveChange =
    (name === "rm" && recursiveFlag(args, /[rR]/, "--recursive")) ||
    (["chmod", "chown", "chgrp"].includes(name) && recursiveFlag(args, /R/, "--recursive"));

  const roots = recursiveChange ? pathOperands(argv) : recursiveRoots(name, argv);
  for (const root of roots ?? []) {
    if (await reachesHomeOrProtected(root, context.cwd, floor)) {
      return recursiveChange
        ? "Command recursively deletes or changes ownership or permissions of root, home, or a protected path."
        : "Command recursively reads or copies root, home, or a protected path.";
    }
  }

  if (credentialCommand(name, args)) {
    return "Command prints stored credentials.";
  }

  if (privilegedContainer(name, args)) {
    return "Command starts a container with host mounts or extra privileges.";
  }

  if (persistentJob(name, args)) {
    return "Command schedules or installs a persistent job.";
  }

  if (isInterpreter(name) && context.downloaded) {
    return "Command runs downloaded content in a shell or interpreter.";
  }

  const scripts =
    name === "eval"
      ? [args.join(" ")]
      : shellInterpreters.has(name) || name === "source" || name === "."
        ? shellScripts(args, command)
        : [];

  for (const script of scripts) {
    const reason = await checkScript(script, context.cwd, floor, context.depth + 1);
    if (reason) {
      return reason;
    }
  }

  return undefined;
};

const programName = (command: SimpleCommand) => {
  const program = programArgs(command.words)[0];
  return program === undefined ? undefined : basename(program);
};

const downloads = (commands: SimpleCommand[]): boolean =>
  commands.some(
    (command) => downloaders.has(programName(command) ?? "") || downloads(command.nested),
  );

const checkCommand = async (
  command: SimpleCommand,
  context: CommandContext,
  floor: Floor,
): Promise<string | undefined> => {
  const reason = await checkCommands(command.nested, context.cwd, floor, context.depth);
  if (reason) {
    return reason;
  }

  const argv = programArgs(command.words);
  if (argv[0]?.includes(dynamicValue)) {
    return "Command runs a program chosen at run time.";
  }

  const words = [
    ...command.words.slice(0, command.words.length - argv.length).flatMap(pathCandidates),
    ...(argv.length ? [argv[0]!, ...pathOperands(argv)] : []),
  ];

  const targets = command.redirects
    .filter(({ op }) => op !== "<<" && op !== "<<-" && op !== "<<<")
    .map(({ target }) => target);

  for (const word of [...words, ...targets]) {
    if (await referencesProtected(word, context.cwd, floor)) {
      return "Command references a protected credential, configuration, or Vibestar data path.";
    }
  }

  const deviceWrites = [
    ...command.redirects
      .filter(
        ({ op, target }) => writeRedirects.has(op) || (op === ">&" && !/^(?:\d+|-)$/.test(target)),
      )
      .map(({ target }) => target),
    ...(argv[0] && basename(argv[0]) === "tee"
      ? argv.slice(1).filter((arg) => !arg.startsWith("-"))
      : []),
  ];

  if (deviceWrites.some((target) => writesDevice(target, context.cwd))) {
    return "Command writes directly to a device.";
  }

  if (!argv.length) {
    return undefined;
  }

  for (const invocation of invocations(argv)) {
    const hit = await checkArgv(invocation, command, context, floor);
    if (hit) {
      return hit;
    }
  }

  return undefined;
};

/** The directory after a `cd`, `pushd`, or `popd`; null once it can no longer be known. */
const nextDirectory = async (argv: string[], cwd: string | null, floor: Floor) => {
  const name = argv[0];
  if (name === "popd") {
    return null;
  }

  if (name !== "cd" && name !== "pushd") {
    return cwd;
  }

  const target = argv.slice(1).find((arg) => arg === "-" || !arg.startsWith("-"));
  if (target === undefined) {
    return floor.homes.at(-1)!;
  }

  return target === "-" ? null : ((await resolveWord(target, cwd, floor)) ?? null);
};

const checkCommands = async (
  commands: SimpleCommand[],
  cwd: string | null,
  floor: Floor,
  depth: number,
): Promise<string | undefined> => {
  floor.commands += commands.length;
  if (floor.commands > maxCommands) {
    return "Command has too many parts to inspect.";
  }

  let current = cwd;
  for (const [index, command] of commands.entries()) {
    let downloaded = command.nested.some((nested) => downloads([nested]));
    for (let previous = index; !downloaded && commands[previous]?.piped; previous--) {
      downloaded = downloads([commands[previous - 1]!]);
    }

    const reason = await checkCommand(command, { cwd: current, downloaded, depth }, floor);
    if (reason) {
      return reason;
    }

    current = await nextDirectory(programArgs(command.words), current, floor);
  }

  return undefined;
};

const checkScript = async (
  script: string,
  cwd: string | null,
  floor: Floor,
  depth = 0,
): Promise<string | undefined> => {
  if (depth > maxScriptNesting) {
    return "Command nests shells too deeply to inspect.";
  }

  if (script.length > maxCommandLength) {
    return "Command is too long to inspect.";
  }

  const commands = parseShell(script, floor.home);
  if (!commands) {
    return "Command quoting or nesting could not be inspected.";
  }

  return checkCommands(commands, cwd, floor, depth);
};

export const allPathsInsideWorkspace = async (
  cwd: string,
  paths: string[],
  workspaceRoots: string[],
  home = homedir(),
): Promise<boolean> => {
  const canonicalCwd = await realpath(cwd).catch(() => resolve(cwd));
  const roots = await withCanonical(workspaceRoots.length ? workspaceRoots : [canonicalCwd]);

  for (const rawPath of paths) {
    if (rawPath && !isWithinAny(await resolveCanonicalPath(canonicalCwd, rawPath, home), roots)) {
      return false;
    }
  }

  return true;
};

/**
 * The hard never-allow list, checked on the raw command and file targets before any automatic
 * approval. It is best effort, not a shell interpreter: a hit forces a one-time prompt, and
 * anything it cannot inspect is treated as a hit.
 */
export const checkSafetyFloor = async (
  input: SafetyCheckInput,
  home = homedir(),
): Promise<string | undefined> => {
  const cwd = await realpath(input.cwd).catch(() => resolve(input.cwd));
  const floor = await createFloor(input, cwd, home);

  for (const rawPath of input.paths) {
    const path = rawPath ? await resolveCanonicalPath(cwd, rawPath, home) : undefined;
    if (path && isProtected(path, floor)) {
      return "Targets a protected credential, configuration, or Vibestar data path.";
    }

    if (path && input.kind === "edit" && !isWithinAny(path, floor.workspaceRoots)) {
      return "Edits outside the active workspace require explicit approval.";
    }
  }

  if (input.kind === "edit" && !input.paths.some(Boolean)) {
    return "The files this edit changes are unknown.";
  }

  if (input.kind === "command" && input.command === undefined) {
    return "The command is not available for inspection.";
  }

  return input.command === undefined ? undefined : checkScript(input.command, cwd, floor);
};
