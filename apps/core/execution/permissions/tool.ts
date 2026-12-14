import { z } from "zod";

import { AdeError } from "../../domain";
import type { NativeTool } from "../../tools/transport";
import { object } from "../providers/contracts";
import type { PermissionBroker } from "./broker";
import type { WorkspaceAccess } from "../contracts";
import type { PermissionMode, PermissionToolKind } from "./contracts";

interface PermissionRunBinding {
  sessionId: string;
  teamId?: string;
  runId: string;
  cwd: string;
  workspaceRoots: string[];
  mode: PermissionMode;
  background?: boolean;
  access?: WorkspaceAccess;
  outside?: boolean;
  onWait?: (waiting: boolean) => void;
  signal: AbortSignal;
}

export class PermissionRunContext {
  private binding?: PermissionRunBinding;

  bind = (binding: PermissionRunBinding) => {
    this.binding = binding;
  };

  current = () => this.binding;
}

const readTools = new Set([
  "Read",
  "read",
  "read_file",
  "view_file",
  "Glob",
  "glob",
  "Grep",
  "grep",
  "list",
  "list_dir",
  "grep_search",
  "find_by_name",
]);

const editTools = new Set([
  "Edit",
  "edit",
  "Write",
  "write",
  "MultiEdit",
  "NotebookEdit",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "patch",
  "apply_patch",
  "fileChange",
]);

const commandTools = new Set([
  "Bash",
  "bash",
  "shell",
  "execute",
  "run_command",
  "send_command_input",
  "command",
  "run_shell",
  "run_workspace_command",
]);

/** Tracks provider permission requests so the provider can withdraw one before it is answered. */
export const withdrawablePermissions = () => {
  const pending = new Map<unknown, AbortController>();

  return {
    open: (id: unknown) => {
      const controller = new AbortController();
      pending.set(id, controller);
      return controller.signal;
    },
    /** Returns false when the request was already withdrawn, so it must not be answered. */
    settle: (id: unknown) => pending.delete(id),
    withdraw: (id: unknown) => {
      pending.get(id)?.abort();
      pending.delete(id);
    },
  };
};

export const extractToolPaths = (rawInput: Record<string, unknown>, extraLocations?: unknown) => {
  const paths: string[] = [];

  for (const key of [
    "file_path",
    "filePath",
    "path",
    "Path",
    "AbsolutePath",
    "TargetFile",
    "DirectoryPath",
    "SearchPath",
    "notebook_path",
    "grantRoot",
  ]) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim()) {
      paths.push(value);
    }
  }

  if (Array.isArray(rawInput.files)) {
    for (const entry of rawInput.files) {
      if (typeof entry === "string" && entry.trim()) {
        paths.push(entry);
      } else {
        const path = object(entry).path;
        if (typeof path === "string" && path.trim()) {
          paths.push(path);
        }
      }
    }
  }

  if (Array.isArray(extraLocations)) {
    for (const entry of extraLocations) {
      const path = object(entry).path;
      if (typeof path === "string" && path.trim()) {
        paths.push(path);
      }
    }
  }

  return [...new Set(paths)];
};

const stringField = (input: Record<string, unknown>, keys: string[]) =>
  keys.map((key) => input[key]).find((value): value is string => typeof value === "string");

/** ACP tool kinds that change files. */
const editKinds = new Set(["edit", "delete", "move"]);

/**
 * Classifies a provider tool call from its native payload. A command is only read from structured
 * input, never from a display title, so a call without one cannot be remembered or auto-approved.
 */
export const classifyToolCall = (
  tool: string,
  rawInput: Record<string, unknown>,
  acpKind?: string,
  title?: string,
  locations?: unknown,
): {
  kind: PermissionToolKind;
  command?: string;
  cwd?: string;
  paths: string[];
  summary?: string;
} => {
  const paths = extractToolPaths(rawInput, locations);

  let kind: PermissionToolKind = "external";
  if (acpKind === "read" || readTools.has(tool)) {
    kind = "read";
  } else if (editKinds.has(acpKind ?? "") || editTools.has(tool)) {
    kind = "edit";
  } else if (acpKind === "execute" || commandTools.has(tool)) {
    kind = "command";
  }

  const command = stringField(rawInput, ["command", "CommandLine", "script"]);
  const cwd = stringField(rawInput, ["Cwd", "cwd", "workdir"]);

  return {
    kind,
    ...(command !== undefined ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    paths,
    ...(title ? { summary: title } : {}),
  };
};

export const claudePermissionTool = (
  broker: PermissionBroker,
  context: PermissionRunContext,
): NativeTool => ({
  name: "permission_prompt",
  description: "Authorize a Claude Code tool call through the Vibestar permission broker.",
  rawResponse: true,
  input: z
    .object({
      tool_name: z.string(),
      input: z.record(z.string(), z.unknown()).default({}),
    })
    .passthrough(),
  run: async (raw, signal) => {
    const { tool_name, input } = raw as { tool_name: string; input: Record<string, unknown> };
    const binding = context.current();
    if (!binding) {
      return { behavior: "deny", message: "No active permission context for this turn." };
    }

    const classified = classifyToolCall(tool_name, input);

    const result = await broker.requestPermission({
      sessionId: binding.sessionId,
      teamId: binding.teamId,
      runId: binding.runId,
      mode: binding.mode,
      tool: tool_name,
      kind: classified.kind,
      command: classified.command,
      cwd: binding.cwd,
      paths: classified.paths,
      workspaceRoots: binding.workspaceRoots,
      summary: classified.summary,
      background: binding.background,
      access: binding.access,
      outside: binding.outside,
      onWait: binding.onWait,
      signal: AbortSignal.any([binding.signal, signal]),
    });

    if (result.allowed) {
      return { behavior: "allow", updatedInput: input };
    }

    return {
      behavior: "deny",
      message: result.reason || "Permission denied by user.",
    };
  },
});

/** Asks the broker before a Vibestar shell tool runs a script; throws when it is not allowed. */
export const commandAuthorizer =
  (broker: PermissionBroker, context: PermissionRunContext) =>
  async (script: string, cwd: string, signal: AbortSignal) => {
    const binding = context.current();
    if (!binding) {
      throw new AdeError("permission", "No active permission context for this turn.");
    }

    const result = await broker.requestPermission({
      sessionId: binding.sessionId,
      teamId: binding.teamId,
      runId: binding.runId,
      mode: binding.mode,
      tool: "run_shell",
      kind: "command",
      command: script,
      cwd,
      workspaceRoots: binding.workspaceRoots,
      background: binding.background,
      access: binding.access,
      outside: binding.outside,
      onWait: binding.onWait,
      signal: AbortSignal.any([binding.signal, signal]),
    });

    if (!result.allowed) {
      throw new AdeError(
        "permission",
        result.reason || "Command execution denied by permission policy.",
      );
    }
  };
