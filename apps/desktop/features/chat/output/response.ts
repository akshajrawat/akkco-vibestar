import { object } from "../../../../core/execution/providers/contracts";
import type { AgentEvent, Run } from "../../../lib/types";
import { eventData } from "./events";

const summaryFields = ["summary", "goal", "understanding"];

/** Extract only complete JSON string characters; an unfinished escape waits for the next delta. */
export const streamingSummary = (text: string): string | null => {
  if (!text.trimStart().startsWith("{")) {
    return null;
  }

  const match = /"(?:summary|goal|understanding)"\s*:\s*"/.exec(text);
  if (!match) {
    return null;
  }

  const start = match.index + match[0].length;
  let value = "";
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      break;
    }

    if (char !== "\\") {
      value += char;
      continue;
    }

    const escape = text[i + 1];
    if (!escape) {
      break;
    }

    const length = escape === "u" ? 6 : 2;
    const fragment = text.slice(i, i + length);
    if (fragment.length < length) {
      break;
    }

    try {
      value += JSON.parse(`"${fragment}"`) as string;
    } catch {
      break;
    }

    i += length - 1;
  }

  return value;
};

export const responseSummary = (text: string): string => {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const fields = value as Record<string, unknown>;
      const key = summaryFields.find((key) => typeof fields[key] === "string");
      if (key) {
        return String(fields[key]);
      }
    }
  } catch {
    // A partially streamed summary is still an answer, not a schema envelope.
  }

  return streamingSummary(text) ?? text;
};

/** ACP stores progress and answers together. Narrow the visible reply only when its text
 * after the last work matches the end of the saved response. */
export const acpReplyOverrides = (runs: Run[], events: AgentEvent[]) => {
  const summaries = new Map(
    runs.flatMap((run) =>
      run.status === "completed" &&
      run.output &&
      (run.provider === "opencode" || run.provider === "antigravity")
        ? [[run.id, responseSummary(run.output).trimEnd()] as const]
        : [],
    ),
  );

  const overrides = new Map<string, string>();
  if (!summaries.size) {
    return overrides;
  }

  const replies = new Map<string, { text: string; lastId: unknown; workedSinceText: boolean }>();

  const ordered = [
    ...new Map(
      events
        .filter((event) => summaries.has(event.run_id) && event.stream === "stdout")
        .map((event) => [event.id, event]),
    ).values(),
  ].sort((a, b) => a.id - b.id);

  for (const event of ordered) {
    const raw = eventData(event.raw);
    if (raw.method !== "session/update") {
      continue;
    }

    const { sessionUpdate } = object(object(raw.params).update);
    const { call_id, text_delta } = eventData(event.data);
    const reply = replies.get(event.run_id);

    if (
      reply &&
      (sessionUpdate === "tool_call" ||
        (sessionUpdate === "agent_thought_chunk" &&
          typeof text_delta === "string" &&
          text_delta.trim()))
    ) {
      reply.workedSinceText = true;
    }

    if (sessionUpdate !== "agent_message_chunk" || typeof text_delta !== "string" || !text_delta) {
      continue;
    }

    if (!reply || reply.workedSinceText) {
      replies.set(event.run_id, { text: text_delta, lastId: call_id, workedSinceText: false });
      continue;
    }

    reply.text += reply.lastId === call_id ? text_delta : `\n\n${text_delta}`;
    reply.lastId = call_id;
  }

  for (const [id, { text }] of replies) {
    const reply = text.trimEnd();
    const summary = summaries.get(id)!;
    if (reply.trim() && summary !== reply && summary.endsWith(reply)) {
      overrides.set(id, JSON.stringify({ summary: reply }));
    }
  }

  return overrides;
};
