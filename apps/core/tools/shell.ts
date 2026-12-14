import { z } from "zod";

import { AdeError, type WorkspaceAssignment } from "../domain";
import { execute } from "../execution/runtime/process";
import { hostInvocation } from "../execution/runtime/sandbox";
import type { Database } from "../storage/database";
import type { GitWorkspace } from "../workspace/git/worktrees";
import type { NativeTool } from "./transport";

const outputLimit = 16000;

/** Gives providers without their own shell (Claude) host Bash in the turn's workspace. */
export const shellTool = ({
  root,
  db,
  git,
  assignment,
  readOnly,
  viberSessionId,
  sharedComputer,
  authorize,
  beforeSpawn,
  secrets,
}: {
  root: string;
  db: Database;
  git: Pick<GitWorkspace, "assertWritableWorkspaceEntries">;
  assignment: () => WorkspaceAssignment;
  readOnly: boolean;
  viberSessionId?: string;
  sharedComputer?: { files: string; socket?: string };
  authorize?: (script: string, cwd: string, signal: AbortSignal) => Promise<void>;
  beforeSpawn?: () => void;
  /** Environment variables the user provided through Secret Cards during this turn. */
  secrets?: () => Record<string, string>;
}): NativeTool => ({
  name: "run_shell",
  description:
    "Run a Bash script in the current Viber workspace. Use this for shell commands, Git, tests, and the Shared Computer command endpoint when available. Use a new call for each script.",
  input: z.strictObject({
    script: z
      .string()
      .trim()
      .min(1)
      .max(32000)
      .refine((script) => !script.includes("\0")),
  }),
  run: async (input, signal) => {
    const { script } = input as { script: string };
    const task = assignment();

    const invocation = await hostInvocation(
      root,
      db,
      task,
      { program: "/bin/bash", args: ["--noprofile", "--norc", "-c", script] },
      readOnly,
      undefined,
      undefined,
      undefined,
      [],
      viberSessionId,
      sharedComputer,
    );

    if (!authorize) {
      throw new AdeError("permission", "Shell commands require a permission context.");
    }

    await authorize(script, invocation.cwd, signal);

    if (!readOnly) {
      await git.assertWritableWorkspaceEntries(task);
    }

    const result = await execute({
      ...invocation,
      env: { ...secrets?.(), ...invocation.env },
      signal,
      timeoutMs: 125_000,
      beforeSpawn,
    });

    return {
      code: result.code,
      stdout: result.stdout.slice(0, outputLimit),
      stderr: result.stderr.slice(0, outputLimit),
      truncated: Boolean(
        result.stdout_truncated ||
        result.stderr_truncated ||
        result.stdout.length > outputLimit ||
        result.stderr.length > outputLimit,
      ),
    };
  },
});
