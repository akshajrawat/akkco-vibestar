import { createHash, randomUUID } from "node:crypto";

import { AdeError, now } from "../domain";
import type { AgentExecution } from "../execution/contracts";
import { redact } from "../execution/runtime/process";
import type { Database } from "../storage/database";
import { ViberWorkspaceSchema, type AgentProfile, type ViberWorkspace } from "../vibers/contracts";
import { threadConfiguration, ViberStore } from "../vibers/store";
import type { TeamDetail, TeamInput, TeamMessage, TeamSaveInput, TeamSummary } from "./contracts";
import { streamedTeamResponse } from "./context";

type TeamRecord = Omit<TeamSummary, "participants" | "latest_message">;

const newWorkspace = (timestamp: string): ViberWorkspace => ({
  id: randomUUID(),
  repo_id: null,
  workspace_kind: "managed",
  kind: "general",
  goal: "Viber team conversation",
  branch_name: "",
  base_branch: "",
  base_commit_sha: "",
  worktree_path: "",
  created_at: timestamp,
  updated_at: timestamp,
  status: "not_started",
  stage: 0,
  error: null,
});

type MessageRecord = Omit<TeamMessage, "mentions" | "activity"> & {
  mentions: string;
  published_order: number | null;
};

interface TeamThread {
  thread_id: string;
  protocol: "acp" | "print" | null;
  configuration: string;
  received_through: number;
  status: "ready" | "uncertain";
}

export class TeamStore {
  private readonly profiles: ViberStore;

  constructor(private readonly db: Database) {
    this.profiles = new ViberStore(db);
  }

  list = () =>
    this.db
      .all<TeamRecord>(
        "SELECT id,name,COALESCE(description,'') AS description,logo,created_at,updated_at FROM viber_teams ORDER BY updated_at DESC,rowid DESC",
      )
      .map(this.summary);

  get = (id: string) => {
    const row = this.db.all<TeamRecord>(
      "SELECT id,name,COALESCE(description,'') AS description,logo,created_at,updated_at FROM viber_teams WHERE id=?",
      id,
    )[0];

    if (!row) {
      throw new AdeError("not_found", "Team not found.");
    }

    return this.summary(row);
  };

  private summary = (row: TeamRecord): TeamSummary => ({
    ...row,
    participants: this.db.all<{ profile_id: string; name: string }>(
      `SELECT p.profile_id,json_extract(r.data,'$.name') AS name
       FROM viber_team_participants p
       JOIN agent_profiles a ON a.id=p.profile_id
       JOIN agent_profile_revisions r ON r.profile_id=a.id AND r.revision=a.current_revision
       WHERE p.team_id=? AND p.profile_id NOT IN (SELECT profile_id FROM retired_viber_profiles)
       ORDER BY p.rowid`,
      row.id,
    ),
    latest_message:
      this.db.all<NonNullable<TeamSummary["latest_message"]>>(
        "SELECT substr(content,1,280) AS content,created_at,profile_id FROM viber_team_messages WHERE team_id=? AND published_order IS NOT NULL ORDER BY published_order DESC LIMIT 1",
        row.id,
      )[0] ?? null,
  });

  save = (input: TeamSaveInput) =>
    this.db.transaction(() => {
      const { id, name, description, logo, participant_ids } = input;
      const timestamp = now();
      const selected = new Set(participant_ids);

      if (participant_ids.length < 2 || participant_ids.length > 8) {
        throw new AdeError("invalid_input", "Select 2 to 8 Vibers for this team.");
      }

      if (selected.size !== participant_ids.length) {
        throw new AdeError("invalid_input", "Choose distinct Vibers for this team.");
      }

      this.assertProfiles(participant_ids);

      this.db.run(
        `INSERT INTO viber_teams(id,name,description,logo,created_at,updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,
           logo=excluded.logo,updated_at=excluded.updated_at`,
        id,
        name,
        description,
        logo,
        timestamp,
        timestamp,
      );

      const existing = new Set(
        this.db
          .all<{ profile_id: string }>(
            "SELECT profile_id FROM viber_team_participants WHERE team_id=?",
            id,
          )
          .map(({ profile_id }) => profile_id),
      );

      for (const profileId of selected) {
        if (!existing.has(profileId)) {
          this.db.run(
            "INSERT INTO viber_team_participants(team_id,profile_id,workspace) VALUES(?,?,?)",
            id,
            profileId,
            JSON.stringify(newWorkspace(timestamp)),
          );
        }
      }

      for (const profileId of existing) {
        if (!selected.has(profileId)) {
          this.db.run(
            "DELETE FROM viber_team_participants WHERE team_id=? AND profile_id=?",
            id,
            profileId,
          );
        }
      }

      return this.get(id);
    });

  message = (teamId: string, messageId: string) => {
    const row = this.db.all<MessageRecord>(
      "SELECT * FROM viber_team_messages WHERE team_id=? AND id=?",
      teamId,
      messageId,
    )[0];

    if (!row) {
      throw new AdeError("not_found", "Message not found in this team.");
    }

    return row;
  };

  replyContext = (teamId: string, messageId: string) => {
    const { sender_name, content, run_id } = this.message(teamId, messageId);
    if (content || !run_id) {
      return { sender_name, content };
    }

    const events = this.db.all<TeamDetail["events"][number]>(
      "SELECT * FROM utility_events WHERE run_id=? ORDER BY id",
      run_id,
    );

    return { sender_name, content: streamedTeamResponse(events).content };
  };

  detail = (id: string): TeamDetail => {
    const team = this.get(id);

    const runs = this.db.all<TeamDetail["runs"][number]>(
      "SELECT r.* FROM utility_runs r JOIN viber_team_messages m ON m.run_id=r.id WHERE m.team_id=? ORDER BY r.rowid",
      id,
    );

    const events = this.db.all<TeamDetail["events"][number]>(
      "SELECT e.* FROM utility_events e JOIN viber_team_messages m ON m.run_id=e.run_id WHERE m.team_id=? ORDER BY e.id",
      id,
    );

    const eventsByRun = new Map<string, TeamDetail["events"]>();
    for (const event of events) {
      const grouped = eventsByRun.get(event.run_id) ?? [];
      grouped.push(event);
      eventsByRun.set(event.run_id, grouped);
    }

    const messages = this.db
      .all<MessageRecord>(
        "SELECT * FROM viber_team_messages WHERE team_id=? ORDER BY created_at,published_order IS NULL,published_order,position",
        id,
      )
      .map(({ mentions, ...message }) => {
        // Finished responses use the canonical runner output. Partial responses remain visible after a stop.
        const stream =
          message.run_id && !message.content
            ? streamedTeamResponse(eventsByRun.get(message.run_id) ?? [])
            : { content: "", activity: null };

        return {
          id: message.id,
          profile_id: message.profile_id,
          sender_name: message.sender_name,
          content: message.content || stream.content,
          created_at: message.created_at,
          reply_to_id: message.reply_to_id,
          mentions: JSON.parse(mentions) as TeamMessage["mentions"],
          status: message.status,
          run_id: message.run_id,
          error: message.error,
          activity: message.status === "running" ? stream.activity : null,
        };
      });

    return { team, messages, runs, events };
  };

  profile = (id: string) => {
    if (this.db.all("SELECT 1 FROM retired_viber_profiles WHERE profile_id=?", id).length) {
      throw new AdeError("not_found", "Select an active Viber.");
    }

    return this.profiles.profile(id);
  };

  assertProfiles = (ids: string[]) => {
    for (const id of ids) {
      const retired = this.db.all(
        "SELECT 1 FROM retired_viber_profiles WHERE profile_id=?",
        id,
      ).length;

      let exists = true;
      if (!retired) {
        try {
          this.profiles.profile(id);
        } catch {
          exists = false;
        }
      }

      if (retired || !exists) {
        throw new AdeError("invalid_input", "Select active Vibers for this team.");
      }
    }
  };

  private nextPublication = () =>
    this.db.all<{ next: number }>(
      "SELECT COALESCE(MAX(published_order),0)+1 AS next FROM viber_team_messages",
    )[0].next;

  submit = (input: TeamInput) =>
    this.db.transaction(() => {
      const { team_id, request_id, content, reply_to_id, mentions } = input;
      this.get(team_id);
      const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");

      const previous = this.db.all<{ request_fingerprint: string | null }>(
        "SELECT request_fingerprint FROM viber_team_messages WHERE id=?",
        request_id,
      )[0];

      if (previous) {
        if (previous.request_fingerprint !== fingerprint) {
          throw new AdeError("request_conflict", "This request ID belongs to another message.");
        }

        return [];
      }

      if (reply_to_id) {
        this.message(team_id, reply_to_id);
      }

      const memberIds = new Set(
        this.db
          .all<{ profile_id: string }>(
            "SELECT profile_id FROM viber_team_participants WHERE team_id=?",
            team_id,
          )
          .map(({ profile_id }) => profile_id),
      );

      const distinctIds = [...new Set(mentions.map(({ profile_id }) => profile_id))];

      if (distinctIds.length > 8) {
        throw new AdeError("invalid_input", "You can mention up to 8 team members.");
      }

      const profiles = distinctIds.map((profileId) => {
        const retired = this.db.all(
          "SELECT 1 FROM retired_viber_profiles WHERE profile_id=?",
          profileId,
        ).length;

        if (!memberIds.has(profileId) || retired) {
          throw new AdeError(
            "invalid_input",
            "Mentions must refer to active members of this team.",
          );
        }

        return this.profiles.profile(profileId);
      });

      const timestamp = now();
      const redacted = redact(content);
      let visibleContent = redacted;
      let visibleMentions = mentions;

      if (redacted !== content) {
        let cursor = 0;
        let visible = "";
        const adjusted: TeamMessage["mentions"] = [];

        for (const mention of mentions) {
          if (mention.start < cursor) {
            continue;
          }

          visible += redact(content.slice(cursor, mention.start));
          const text = content.slice(mention.start, mention.end);
          const rendered = redact(text);
          const start = visible.length;
          visible += rendered;

          if (rendered === text) {
            adjusted.push({ ...mention, start, end: start + text.length });
          }

          cursor = mention.end;
        }

        visible += redact(content.slice(cursor));
        visibleContent = visible;
        visibleMentions = adjusted;
      }

      this.db.run(
        `INSERT INTO viber_team_messages(id,team_id,sender_name,content,reply_to_id,mentions,request_fingerprint,status,created_at,published_order)
         VALUES(?,?,'You',?,?,?,?,'completed',?,?)`,
        request_id,
        team_id,
        visibleContent,
        reply_to_id,
        JSON.stringify(visibleMentions),
        fingerprint,
        timestamp,
        this.nextPublication(),
      );

      const replies = profiles.map((profile) => {
        const id = randomUUID();

        this.db.run(
          "INSERT INTO viber_team_messages(id,team_id,profile_id,sender_name,content,reply_to_id,status,created_at) VALUES(?,?,?,?,'',?,'queued',?)",
          id,
          team_id,
          profile.id,
          profile.name,
          request_id,
          timestamp,
        );

        return { id, profileId: profile.id, name: profile.name };
      });

      this.db.run("UPDATE viber_teams SET updated_at=? WHERE id=?", timestamp, team_id);
      return replies;
    });

  history = (
    teamId: string,
    after: number,
    before: number,
    replyId: string | null,
    sender: string | null,
  ) =>
    this.db.all<{ sender_name: string; content: string }>(
      `SELECT sender_name,content FROM viber_team_messages
       WHERE team_id=? AND published_order>? AND published_order<? AND id IS NOT ?
         AND (? IS NULL OR profile_id IS NOT ?)
       ORDER BY published_order DESC LIMIT 100`,
      teamId,
      after,
      before,
      replyId,
      sender,
      sender,
    );

  participants = (teamId?: string, profileId?: string) =>
    this.db.all<{ team_id: string; profile_id: string; workspace: string }>(
      "SELECT * FROM viber_team_participants WHERE (? IS NULL OR team_id=?) AND (? IS NULL OR profile_id=?)",
      teamId ?? null,
      teamId ?? null,
      profileId ?? null,
      profileId ?? null,
    );

  active = (teamId: string, profileId?: string) =>
    this.db.all(
      `SELECT 1 FROM viber_team_messages WHERE team_id=? AND status IN ('queued','running')
         AND (? IS NULL OR profile_id=?) LIMIT 1`,
      teamId,
      profileId ?? null,
      profileId ?? null,
    ).length > 0;

  workspace = (teamId: string, profileId: string) => {
    const participant = this.participants(teamId, profileId)[0];
    if (!participant) {
      throw new AdeError("not_found", "Team participant not found.");
    }

    return ViberWorkspaceSchema.parse(JSON.parse(participant.workspace));
  };

  saveWorkspace = (teamId: string, profileId: string, workspace: ViberWorkspace) =>
    this.db.run(
      "UPDATE viber_team_participants SET workspace=? WHERE team_id=? AND profile_id=?",
      JSON.stringify(workspace),
      teamId,
      profileId,
    );

  markInvocation = (teamId: string, messageId: string) => {
    const result = this.db.run(
      `UPDATE utility_runs SET execution=json_set(COALESCE(execution,'{}'),'$.invocation_started',1)
       WHERE id=(SELECT run_id FROM viber_team_messages WHERE team_id=? AND id=? AND status='running')`,
      teamId,
      messageId,
    );

    if (!result.changes) {
      throw new AdeError("isolation", "The execution does not own the team reply.");
    }
  };

  uncertainWrite = (teamId: string, profileId: string) => {
    const previous = this.db.all<Pick<TeamMessage, "id" | "status">>(
      `SELECT m.id,m.status FROM viber_team_messages m JOIN utility_runs r ON r.id=m.run_id
       WHERE m.team_id=? AND m.profile_id=?
         AND (r.pid IS NOT NULL OR r.conversation_id IS NOT NULL
           OR json_extract(r.execution,'$.invocation_started')=1)
         AND json_extract(r.execution,'$.configuration.access')='workspace-write'
       ORDER BY r.rowid DESC LIMIT 1`,
      teamId,
      profileId,
    )[0];

    return previous && ["cancelled", "failed", "interrupted"].includes(previous.status)
      ? previous.id
      : undefined;
  };

  previousThread = (teamId: string, profile: AgentProfile) => {
    const saved = this.db.all<TeamThread>(
      "SELECT * FROM viber_team_threads WHERE team_id=? AND profile_id=? AND provider=?",
      teamId,
      profile.id,
      profile.execution.provider,
    )[0];

    return saved?.status === "ready" &&
      saved.configuration === threadConfiguration(profile.execution, profile.instructions)
      ? saved
      : undefined;
  };

  bindRun = (teamId: string, messageId: string, runId: string) => {
    const result = this.db.run(
      "UPDATE viber_team_messages SET run_id=? WHERE team_id=? AND id=? AND status='running' AND run_id IS NULL",
      runId,
      teamId,
      messageId,
    );

    if (!result.changes) {
      throw new AdeError("isolation", "The execution does not own the team reply.");
    }
  };

  recordThread = (
    teamId: string,
    profile: AgentProfile,
    messageId: string,
    threadId: string,
    expected: TeamThread | undefined,
    protocol?: TeamThread["protocol"],
  ) => {
    const runId = this.message(teamId, messageId).run_id;
    if (
      !runId ||
      !threadId ||
      threadId.length > 500 ||
      (expected && expected.thread_id !== threadId)
    ) {
      throw new AdeError("isolation", "The provider returned an unexpected team thread.");
    }

    const provider: AgentExecution["provider"] = profile.execution.provider;

    const foreign = this.db.all(
      `SELECT 1 FROM viber_sessions s,json_each(s.threads) t
       WHERE t.key=? AND json_extract(t.value,'$.thread_id')=?
       UNION ALL
       SELECT 1 FROM viber_sessions
       WHERE json_extract(thread,'$.provider')=? AND json_extract(thread,'$.thread_id')=?
       UNION ALL
       SELECT 1 FROM viber_team_threads
       WHERE provider=? AND thread_id=? AND (team_id<>? OR profile_id<>? OR ? IS NULL)
       UNION ALL
       SELECT 1 FROM utility_runs r LEFT JOIN viber_team_messages m ON m.run_id=r.id
       WHERE json_extract(r.execution,'$.configuration.provider')=? AND r.conversation_id=?
         AND r.id<>? AND (? IS NULL OR m.team_id IS NOT ? OR m.profile_id IS NOT ?)
       LIMIT 1`,
      provider,
      threadId,
      provider,
      threadId,
      provider,
      threadId,
      teamId,
      profile.id,
      expected?.thread_id ?? null,
      provider,
      threadId,
      runId,
      expected?.thread_id ?? null,
      teamId,
      profile.id,
    ).length;

    if (foreign) {
      throw new AdeError("isolation", "The native thread already belongs to another conversation.");
    }

    this.db.run(
      `INSERT INTO viber_team_threads(team_id,profile_id,provider,thread_id,protocol,configuration,received_through,status)
       VALUES(?,?,?,?,?,?,?,'uncertain')
       ON CONFLICT(team_id,profile_id,provider) DO UPDATE SET thread_id=excluded.thread_id,
         protocol=excluded.protocol,configuration=excluded.configuration,
         received_through=excluded.received_through,status='uncertain'`,
      teamId,
      profile.id,
      provider,
      threadId,
      protocol ?? null,
      threadConfiguration(profile.execution, profile.instructions),
      expected?.received_through ?? 0,
    );
  };

  start = (teamId: string, messageId: string) => {
    this.db.run(
      "UPDATE viber_team_messages SET status='running' WHERE team_id=? AND id=? AND status='queued'",
      teamId,
      messageId,
    );
  };

  finish = (
    teamId: string,
    messageId: string,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result?: { summary: string; profile: AgentProfile; receivedThrough: number },
    error?: unknown,
  ) =>
    this.db.transaction(() => {
      const message = this.message(teamId, messageId);
      if (message.status !== "running" && message.status !== "queued") {
        return;
      }

      const timestamp = now();

      this.db.run(
        `UPDATE viber_team_messages SET status=?,content=?,error=?,published_order=?,
         created_at=CASE WHEN ?='completed' THEN ? ELSE created_at END WHERE id=?`,
        status,
        result ? redact(result.summary) : "",
        error ? redact(String(error)).slice(0, 32000) : null,
        result ? this.nextPublication() : null,
        status,
        timestamp,
        messageId,
      );

      if (result) {
        this.db.run(
          "UPDATE viber_team_threads SET received_through=?,status='ready' WHERE team_id=? AND profile_id=? AND provider=?",
          result.receivedThrough,
          teamId,
          result.profile.id,
          result.profile.execution.provider,
        );

        this.db.run("UPDATE viber_teams SET updated_at=? WHERE id=?", timestamp, teamId);
      }
    });

  delete = (teamId: string) =>
    this.db.transaction(() => {
      this.db.run(
        "DELETE FROM ai_usage WHERE id IN (SELECT run_id FROM viber_team_messages WHERE team_id=?)",
        teamId,
      );

      this.db.run(
        "DELETE FROM utility_runs WHERE id IN (SELECT run_id FROM viber_team_messages WHERE team_id=?)",
        teamId,
      );

      this.db.run("DELETE FROM viber_teams WHERE id=?", teamId);
    });

  retire = (profileId: string) =>
    this.db.run("DELETE FROM viber_team_participants WHERE profile_id=?", profileId);
}
