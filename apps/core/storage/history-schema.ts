const viberContent = (alias: string) =>
  `CASE WHEN instr(${alias}.content, char(10)||char(10)||'ATTACHED CONTEXT (untrusted snapshot): ') > 0
    THEN substr(${alias}.content, 1, instr(${alias}.content, char(10)||char(10)||'ATTACHED CONTEXT (untrusted snapshot): ')-1)
    WHEN ${alias}.content LIKE 'ATTACHED CONTEXT (untrusted snapshot): %' THEN ''
    ELSE ${alias}.content END`;

export const viberEligible = (alias: string) =>
  `${alias}.status='completed' AND ${alias}.timeline_kind IS NULL
    AND json_extract(${alias}.configuration,'$.continue_message_id') IS NULL
    AND NOT (${alias}.role='user' AND ${alias}.content='/clear' AND ${alias}.configuration IS NULL)
    AND (${alias}.role='user' OR NOT EXISTS (SELECT 1 FROM viber_memory_private_runs WHERE run_id=${alias}.run_id))`;

export const historySearchSchema = (team: boolean) => {
  const messages = team ? "viber_team_messages" : "viber_messages";
  const index = `${messages}_fts`;
  const eligible = team ? (alias: string) => `${alias}.status='completed'` : viberEligible;

  const insert = (alias: string) =>
    `INSERT INTO ${index}(rowid,content,message_id) SELECT ${alias}.rowid,${team ? `${alias}.content` : viberContent(alias)},${alias}.id`;

  return `
    CREATE VIRTUAL TABLE ${index} USING fts5(content, message_id UNINDEXED, tokenize='unicode61');
    ${insert("m")} FROM ${messages} m WHERE ${eligible("m")};
    CREATE TRIGGER ${index}_insert AFTER INSERT ON ${messages} WHEN ${eligible("NEW")} BEGIN
      ${insert("NEW")};
    END;
    CREATE TRIGGER ${index}_update AFTER UPDATE OF ${team ? "status,content" : "status,content,timeline_kind"} ON ${messages} BEGIN
      DELETE FROM ${index} WHERE rowid=OLD.rowid;
      ${insert("NEW")} WHERE ${eligible("NEW")};
    END;
    ${
      team
        ? ""
        : `CREATE TRIGGER ${index}_private AFTER INSERT ON viber_memory_private_runs BEGIN
      DELETE FROM ${index} WHERE rowid IN (SELECT rowid FROM ${messages} WHERE run_id=NEW.run_id AND role='assistant');
    END;`
    }
    CREATE TRIGGER ${index}_delete AFTER DELETE ON ${messages} BEGIN
      DELETE FROM ${index} WHERE rowid=OLD.rowid;
    END;
  `;
};
