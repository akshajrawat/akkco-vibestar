import { z } from "zod";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { AdeError, type WorkspaceAssignment } from "../../domain";
import type { Engine } from "../../execution/engine";
import { redact } from "../../execution/runtime/process";
import { workspaceEntry } from "../../workspace/paths";
import { browserUrl } from "../computer/urls";
import type { NativeTool } from "../transport";

const readInput = z.strictObject({ path: z.string().min(1).max(2000) });
const relativeTarget = (path: string) => path.replace(/^(?:\.\/)+/, "");

export const scheduleEvidenceTools = (
  host: Pick<Engine, "git">,
  workspace: WorkspaceAssignment,
) => {
  const files = new Set<string>();

  const tool: NativeTool = {
    name: "read_schedule_file",
    description: "Read a text file in this Viber's workspace to verify a scheduled observation.",
    input: readInput,
    run: async (raw, signal) => {
      const path = relativeTarget(readInput.parse(raw).path);
      signal.throwIfAborted();
      const root = await host.git.assertOwnedTask(workspace);
      const entry = await workspaceEntry(root, path);

      const unavailable = () => {
        throw new AdeError("unverified", "Use an available text file up to 32,000 characters.");
      };

      if (!entry.metadata?.isFile() || entry.metadata.nlink !== 1 || entry.metadata.size > 128000) {
        return unavailable();
      }

      const handle = await open(
        entry.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );

      try {
        const before = await handle.stat();
        if (
          before.dev !== entry.metadata.dev ||
          before.ino !== entry.metadata.ino ||
          before.size !== entry.metadata.size ||
          (await realpath(`/proc/self/fd/${handle.fd}`)) !== entry.path
        ) {
          return unavailable();
        }

        const buffer = Buffer.alloc(before.size + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const after = await handle.stat();
        const value = buffer.subarray(0, bytesRead);
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
        } catch {
          return unavailable();
        }

        if (
          bytesRead !== before.size ||
          after.ctimeMs !== before.ctimeMs ||
          value.includes(0) ||
          text.length > 32000
        ) {
          return unavailable();
        }

        signal.throwIfAborted();
        files.add(path);
        return { path, text: redact(text) };
      } finally {
        await handle.close();
      }
    },
  };

  return { tool, files };
};

export const assertScheduleEvidence = (
  instructions: string,
  browserReads: ReadonlySet<string> | undefined,
  fileReads: ReadonlySet<string>,
  required = true,
) => {
  const declared = [...instructions.matchAll(/^Target URL:\s*(https:\/\/\S+)\s*$/gim)];

  const urls = declared.length
    ? declared.map((match) => match[1]!)
    : (instructions.match(/https:\/\/[^\s<>`"')\]]+/gi) ?? []).map((url) =>
        url.replace(/[.,;]+$/, ""),
      );

  const files = [...instructions.matchAll(/^Target file:[ \t]*([^\r\n]+)$/gim)].map((match) =>
    relativeTarget(match[1]!.trim()),
  );

  const verifiedUrl = (url: string) => {
    try {
      const parsed = browserUrl(url);
      parsed.hash = "";
      return browserReads?.has(parsed.href);
    } catch {
      return false;
    }
  };

  if (
    (required && !urls.length && !files.length) ||
    !urls.every(verifiedUrl) ||
    !files.every((file) => fileReads.has(file))
  ) {
    throw new AdeError(
      "unverified",
      "Verify each saved target URL or workspace file before recording observations.",
    );
  }
};
