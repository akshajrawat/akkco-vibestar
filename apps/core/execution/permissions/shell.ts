/** Stands in for text whose value is only known when the command runs. */
export const dynamicValue = "\u0000";

export interface Redirect {
  op: string;
  /** The redirected file, the `<<<` string, or a heredoc's body once it has been read. */
  target: string;
  /** Set on an unquoted heredoc, whose body expands substitutions. */
  expands?: boolean;
}

export interface SimpleCommand {
  words: string[];
  redirects: Redirect[];
  /** Commands inside this command's `$(...)`, backtick, `${...}`, and `<(...)` substitutions. */
  nested: SimpleCommand[];
  /** True when stdin is the previous command's output. */
  piped: boolean;
}

const maxNesting = 16;

const redirectOperator = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<&|<>|>|<)/;

const newCommand = (piped: boolean): SimpleCommand => ({
  words: [],
  redirects: [],
  nested: [],
  piped,
});

/** Index of the `}` closing a `${` whose body starts at `start`, skipping quotes and nested `${`. */
const closingBrace = (text: string, start: number) => {
  let depth = 1;
  for (let index = start; index < text.length; index++) {
    const ch = text[index];
    if (ch === "\\") {
      index++;
    } else if (ch === "'" || ch === '"') {
      const end = text.indexOf(ch, index + 1);
      if (end < 0) {
        return undefined;
      }

      index = end;
    } else if (ch === "$" && text[index + 1] === "{") {
      depth++;
      index++;
    } else if (ch === "}" && --depth === 0) {
      return index;
    }
  }

  return undefined;
};

/** Index of the next backtick at or after `start` that is not escaped. */
const closingBacktick = (text: string, start: number) => {
  for (let index = start; index < text.length; index++) {
    if (text[index] === "\\") {
      index++;
    } else if (text[index] === "`") {
      return index;
    }
  }

  return undefined;
};

/** Index of the `'` closing a `$'...'` body that starts at `start`. */
const closingAnsiQuote = (text: string, start: number) => {
  for (let index = start; index < text.length; index++) {
    if (text[index] === "\\") {
      index++;
    } else if (text[index] === "'") {
      return index;
    }
  }

  return undefined;
};

/**
 * Splits shell text into simple commands, best effort. Quotes and escapes are removed, `$HOME`
 * becomes `home`, and every other expansion becomes `dynamicValue`. Substitutions are parsed as
 * nested commands. Scanning stops at `closer` when one is given; the result is undefined when
 * quoting or nesting is unbalanced, so the caller treats the command as uninspectable.
 */
const scan = (
  text: string,
  start: number,
  closer: ")" | undefined,
  home: string,
  nesting: number,
): { commands: SimpleCommand[]; end: number } | undefined => {
  if (nesting > maxNesting) {
    return undefined;
  }

  const commands: SimpleCommand[] = [];
  const heredocs: { redirect: Redirect; owner: SimpleCommand }[] = [];
  let current = newCommand(false);
  let word = "";
  let inWord = false;
  let quoted = false;
  let pendingOp: string | undefined;
  let groups = 0;
  let failed = false;

  const append = (value: string) => {
    word += value;
    inWord = true;
  };

  const finishWord = () => {
    if (!inWord) {
      return;
    }

    if (pendingOp === undefined) {
      current.words.push(word);
    } else {
      const redirect: Redirect = { op: pendingOp, target: word };
      current.redirects.push(redirect);
      if (pendingOp === "<<" || pendingOp === "<<-") {
        redirect.expands = !quoted;
        heredocs.push({ redirect, owner: current });
      }

      pendingOp = undefined;
    }

    word = "";
    inWord = false;
    quoted = false;
  };

  const finishCommand = (piped: boolean) => {
    finishWord();
    failed ||= pendingOp !== undefined;
    if (current.words.length || current.redirects.length || current.nested.length) {
      commands.push(current);
      current = newCommand(piped);
    } else {
      current.piped ||= piped;
    }
  };

  const nested = (body: string, owner = current) => {
    const inner = scan(body, 0, undefined, home, nesting + 1);
    owner.nested.push(...(inner?.commands ?? []));
    return inner !== undefined;
  };

  /** Reads pending heredoc bodies after the newline at `index`; returns the last index read. */
  const readHeredocs = (index: number) => {
    let cursor = index + 1;
    for (const { redirect: heredoc, owner } of heredocs) {
      const lines: string[] = [];
      while (true) {
        if (cursor > text.length) {
          return undefined;
        }

        const lineEnd = text.indexOf("\n", cursor);
        const end = lineEnd < 0 ? text.length : lineEnd;
        const line = text.slice(cursor, end);
        cursor = end + 1;
        const content = heredoc.op === "<<-" ? line.replace(/^\t+/, "") : line;
        if (content === heredoc.target) {
          break;
        }

        lines.push(content);
      }

      heredoc.target = lines.join("\n");
      if (heredoc.expands && !nested(`"${heredoc.target.replaceAll('"', '\\"')}"`, owner)) {
        return undefined;
      }
    }

    heredocs.length = 0;
    return Math.min(cursor, text.length) - 1;
  };

  /** Handles `$` at `index`; returns the index of the last character it consumed. */
  const dollar = (index: number, inDoubleQuotes: boolean): number | undefined => {
    const next = text[index + 1];
    if (next === "(") {
      const inner = scan(text, index + 2, ")", home, nesting + 1);
      if (!inner) {
        return undefined;
      }

      current.nested.push(...inner.commands);
      append(dynamicValue);
      return inner.end;
    }

    if (next === "{") {
      const end = closingBrace(text, index + 2);
      const body = end === undefined ? undefined : text.slice(index + 2, end);
      if (body === undefined || (/[$`]/.test(body) && !nested(body))) {
        return undefined;
      }

      append(body === "HOME" ? home : dynamicValue);
      return end;
    }

    if (next === "'" && !inDoubleQuotes) {
      const end = closingAnsiQuote(text, index + 2);
      if (end === undefined) {
        return undefined;
      }

      const body = text.slice(index + 2, end);
      append(body.includes("\\") ? dynamicValue : body);
      quoted = true;
      return end;
    }

    if (next === '"' && !inDoubleQuotes) {
      return doubleQuoted(index + 2);
    }

    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(index + 1, index + 65))?.[0];
    if (name) {
      append(name === "HOME" ? home : dynamicValue);
      return index + name.length;
    }

    if (next !== undefined && /[0-9@*#?$!_-]/.test(next)) {
      append(dynamicValue);
      return index + 1;
    }

    append("$");
    return index;
  };

  const backtick = (index: number) => {
    const end = closingBacktick(text, index + 1);
    if (end === undefined || !nested(text.slice(index + 1, end).replace(/\\([`$\\])/g, "$1"))) {
      return undefined;
    }

    append(dynamicValue);
    return end;
  };

  /** Reads double-quoted text starting at `start`; returns the index of the closing quote. */
  const doubleQuoted = (start: number): number | undefined => {
    inWord = true;
    quoted = true;
    for (let index = start; index < text.length; index++) {
      const ch = text[index]!;
      if (ch === '"') {
        return index;
      }

      let end: number | undefined = index;
      if (ch === "\\") {
        const after = text[index + 1];
        if (after !== undefined && !'$`"\\\n'.includes(after)) {
          append(ch);
        }

        if (after !== undefined && after !== "\n") {
          append(after);
        }

        end = index + 1;
      } else if (ch === "$") {
        end = dollar(index, true);
      } else if (ch === "`") {
        end = backtick(index);
      } else {
        append(ch);
      }

      if (end === undefined) {
        return undefined;
      }

      index = end;
    }

    return undefined;
  };

  for (let index = start; index < text.length && !failed; index++) {
    const ch = text[index]!;
    const next = text[index + 1];
    let end: number | undefined = index;

    if (ch === "\\") {
      if (next === undefined) {
        return undefined;
      }

      if (next !== "\n") {
        append(next);
        quoted = true;
      }

      end = index + 1;
    } else if (ch === "'") {
      const close = text.indexOf("'", index + 1);
      if (close >= 0) {
        append(text.slice(index + 1, close));
        quoted = true;
      }

      end = close < 0 ? undefined : close;
    } else if (ch === '"') {
      end = doubleQuoted(index + 1);
    } else if (ch === "$") {
      end = dollar(index, false);
    } else if (ch === "`") {
      end = backtick(index);
    } else if (ch === "#" && !inWord) {
      const lineEnd = text.indexOf("\n", index);
      end = lineEnd < 0 ? text.length : lineEnd - 1;
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      finishWord();
    } else if ((ch === "<" || ch === ">") && next === "(") {
      const inner = scan(text, index + 2, ")", home, nesting + 1);
      current.nested.push(...(inner?.commands ?? []));
      append(dynamicValue);
      end = inner?.end;
    } else if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
      if (pendingOp !== undefined) {
        return undefined;
      }

      if (ch !== "&" && inWord && !quoted && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else {
        finishWord();
      }

      pendingOp = redirectOperator.exec(text.slice(index, index + 3))![0];
      end = index + pendingOp.length - 1;
    } else if (ch === "\n") {
      finishCommand(false);
      if (heredocs.length) {
        end = readHeredocs(index);
      }
    } else if (ch === ";") {
      finishCommand(false);
    } else if (ch === "|") {
      finishCommand(next !== "|");
      end = next === "|" || next === "&" ? index + 1 : index;
    } else if (ch === "&") {
      finishCommand(false);
      end = next === "&" ? index + 1 : index;
    } else if (ch === "(") {
      finishCommand(false);
      groups++;
    } else if (ch === ")") {
      finishCommand(false);
      if (groups > 0) {
        groups--;
      } else if (closer === ")") {
        return heredocs.length || failed ? undefined : { commands, end: index };
      }
    } else if (
      (ch === "{" || ch === "}") &&
      !inWord &&
      (next === undefined || /[\s;)]/.test(next))
    ) {
      finishCommand(false);
    } else {
      append(ch);
    }

    if (end === undefined) {
      return undefined;
    }

    index = end;
  }

  finishCommand(false);
  return failed || closer || heredocs.length ? undefined : { commands, end: text.length };
};

export const parseShell = (command: string, home: string) =>
  scan(command, 0, undefined, home, 0)?.commands;
