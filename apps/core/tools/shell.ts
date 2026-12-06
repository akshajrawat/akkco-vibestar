import { z } from "zod";

import type { WorkspaceAssignment } from "../domain";
import { execute } from "../execution/runtime/process";
import { sandboxInvocation } from "../execution/runtime/sandbox";
import type { Database } from "../storage/database";
import type { GitWorkspace } from "../workspace/git/worktrees";
import type { NativeTool } from "./transport";

const outputLimit = 16000;

/** Gives providers without their own shell (Claude) sandboxed Bash in the turn's workspace. */
export const shellTool = ({
  root,
  db,
  git,
  cwd,
  assignment,
  readOnly,
  viberSessionId,
  sharedComputer,
  beforeSpawn,
}: {
  root: string;
  db: Database;
  git: Pick<GitWorkspace, "assertWritableWorkspaceEntries">;
  cwd: string;
  assignment: () => WorkspaceAssignment;
  readOnly: boolean;
  viberSessionId?: string;
  sharedComputer?: { files: string; socket?: string };
  beforeSpawn?: () => void;
}): NativeTool => ({
  name: "run_shell",
  description:
    "Run a Bash script in the current Viber workspace sandbox. Use this for shell commands, Git, tests, and the Shared Computer command endpoint when available. Use a new call for each script.",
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

    const invocation = await sandboxInvocation(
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

    if (!readOnly) {
      await git.assertWritableWorkspaceEntries(task);
    }

    const result = await execute({
      ...invocation,
      cwd,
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
