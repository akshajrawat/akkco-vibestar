import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { CodexProvider } from "../../apps/core/execution/providers/codex/codex";
import { detectFixtureProvider } from "./fixtures";

/** Deterministic Codex-compatible provider that can hold a team turn open for cancellation tests. */
export class TeamTestProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly requests: AgentRunRequest[] = [];

  mode: "success" | "wait" | "fail" | "limit" = "success";

  aborted = false;

  /** Replies used instead of the numbered default, in invocation order. */
  readonly replies: string[] = [];

  private reply = 0;

  invocation = (request: AgentRunRequest) => {
    this.requests.push(request);

    request.signal?.addEventListener("abort", () => {
      this.aborted = true;
    });

    const reply = ++this.reply;
    const text = JSON.stringify(this.replies.shift() ?? `Team reply ${reply}.`);
    const thread = JSON.stringify(request.conversation?.threadId || request.runId);

    return {
      program: process.execPath,
      input: "",
      args: [
        "-e",
        this.mode === "wait"
          ? `
        console.log(JSON.stringify({type:'thread.started',thread_id:${thread}}));
        console.log(JSON.stringify({type:'item.updated',item:{id:'partial-${reply}',type:'agent_message',text_delta:'Working on it.'}}));
        process.on('SIGTERM',()=>process.exit(0));
        setInterval(()=>{},1000);
      `
          : this.mode === "limit"
            ? `
        console.log(JSON.stringify({type:'thread.started',thread_id:${thread}}));
        console.log(JSON.stringify({type:'turn.failed',error:{message:"You've hit your usage limit. Try again at 4:09 PM.",codexErrorInfo:'usageLimitExceeded'}}));
      `
            : this.mode === "fail"
              ? `
        console.log(JSON.stringify({type:'thread.started',thread_id:${thread}}));
        console.log(JSON.stringify({type:'turn.failed',error:{message:'Provider rejected the turn.'}}));
        process.exitCode = 1;
      `
              : `
        console.log(JSON.stringify({type:'thread.started',thread_id:${thread}}));
        console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${text}}}));
        console.log(JSON.stringify({type:'turn.completed'}));
      `,
      ],
    };
  };
}
