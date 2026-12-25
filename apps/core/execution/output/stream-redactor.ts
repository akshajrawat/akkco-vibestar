// State is private to one stream. Only the bounded ambiguous prefix is retained;
// recognized values are suppressed incrementally, regardless of their length.
const fields = [
  "authorization",
  "proxy-authorization",
  "apikey",
  "api_key",
  "api-key",
  "accesstoken",
  "access_token",
  "access-token",
  "refreshtoken",
  "refresh_token",
  "refresh-token",
  "oauthtoken",
  "oauth_token",
  "oauth-token",
  "cookie",
  "set-cookie",
];

export const credentialKey = new RegExp(fields.join("|"), "i");

// Values a user provided through a Secret Card, counted so a value registered twice stays masked.
const providedSecrets = new Map<string, number>();

/** Masks `value` wherever output is redacted until the returned function is called. */
export const registerSecretValue = (value: string) => {
  providedSecrets.set(value, (providedSecrets.get(value) ?? 0) + 1);
  let registered = true;
  return () => {
    if (!registered) {
      return;
    }

    registered = false;
    const count = (providedSecrets.get(value) ?? 1) - 1;
    if (count > 0) {
      providedSecrets.set(value, count);
    } else {
      providedSecrets.delete(value);
    }
  };
};

/** Replaces every registered secret value in `text`, longest first so overlaps are fully masked. */
export const maskSecretValues = (text: string) => {
  let masked = text;
  for (const value of [...providedSecrets.keys()].sort((a, b) => b.length - a.length)) {
    masked = masked.replaceAll(value, "[REDACTED]");
  }

  return masked;
};

const tokens = ["sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "ya29."];
const prefixes = [...fields, ...tokens];

const plainSpan = new RegExp(
  String.raw`[^\x1b\\\uD800-\uDBFF${[...new Set(prefixes.map((prefix) => prefix[0]))].join("")}]+`,
  "iy",
);

const atLineStart = (before: boolean, text: string) => {
  const newline = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
  return (newline >= 0 || before) && /^[ \t-]*$/.test(text.slice(newline + 1));
};

export class StreamRedactor {
  private input = "";

  private pending: { raw: string; value: string }[] = [];

  private mode: "plain" | "separator" | "value" | "token" | "cookieGap" | "opaque" = "plain";

  private field = "";

  private separated = false;

  private fieldSuffix = false;

  // Older CLIs print a bare label and its value separated only by spaces or quotes.
  // An unquoted value counts only when the label starts its line, keeping prose readable.
  private bareLabel = false;

  private lineLabel = false;

  private spaced = false;

  private lineStart = true;

  private pendingAtLineStart = true;

  private cookieHeader = false;

  private continuation: { raw: string; value: string }[] | undefined;

  private quote = "";

  private scheme = "";

  private firstWord = true;

  private afterScheme = false;

  private osc = false;

  private output = "";

  private previous = "";

  private flushContinuation = (separator = "") => {
    const units = this.continuation;
    this.continuation = undefined;
    if (!units) {
      return;
    }

    const label = units
      .map(({ value }) => value)
      .join("")
      .trim();

    const match = /^"([a-z0-9_.-]+)"$|^'([a-z0-9_.-]+)'$|^([a-z0-9_.-]+)$/i.exec(label);
    const key = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").toLowerCase();
    const field = fields.find((name) => key.includes(name));

    // An equals sign in a folded Cookie header starts a cookie pair.
    if (field && (separator === ":" || (separator === "=" && !this.cookieHeader))) {
      this.output += key === field ? units.map(({ raw }) => raw).join("") : "[REDACTED]";

      this.mode = "separator";
      this.field = field;
      this.fieldSuffix = false;
      this.bareLabel = false;
      this.separated = false;
      this.quote = "";
      return;
    }

    for (const unit of units) {
      this.consume(unit.raw, unit.value);
    }
  };

  private consume = (raw: string, value: string) => {
    if (this.continuation) {
      const labelChar = !value || /^[a-z0-9_.\-"' \t]$/i.test(value);
      if (this.continuation.length < 128 && labelChar) {
        this.continuation.push({ raw, value });
        return;
      }

      if (this.continuation.length === 128 && labelChar) {
        this.continuation = undefined;
        this.mode = "opaque";
        this.output += "[REDACTED]";
        return;
      }

      this.flushContinuation(value);
    }

    if (this.mode === "opaque") {
      if (!/^[\r\n]$/.test(value)) {
        return;
      }

      this.mode = "plain";
    }

    if (!value) {
      if (this.pending.length) {
        if (this.pending.length >= 64) {
          this.pending = [];
          this.mode = "opaque";
          this.output += "[REDACTED]";
        } else {
          this.pending.push({ raw, value });
        }
      } else {
        this.output += raw;
      }

      return;
    }

    if (this.mode === "token") {
      if (/^[a-z0-9_.-]$/i.test(value)) {
        return;
      }

      this.mode = this.fieldSuffix ? "separator" : "plain";
    }

    if (this.mode === "cookieGap") {
      if (/^[ \t]$/.test(value)) {
        this.output += raw;
        return;
      }

      this.mode = "plain";
      if (value === ";" || value === "=") {
        this.cookieHeader = true;
        this.mode = "value";
        return;
      }
    }

    if (this.mode === "value") {
      if (this.afterScheme) {
        if (/^[ \t\r\n]$/.test(value)) {
          if (/^[\r\n]$/.test(value)) {
            this.continuation = [];
          }

          return;
        }

        this.afterScheme = false;
        if (/^["']$/.test(value)) {
          this.quote = raw;
          return;
        }
      }

      const cookie = this.field === "cookie" || this.field === "set-cookie";
      if (!this.quote && cookie && /^[;"']$/.test(value)) {
        this.cookieHeader = true;
        return;
      }

      if (!this.quote && cookie && !this.cookieHeader && /^[ \t]$/.test(value)) {
        this.mode = "cookieGap";
        this.output += raw;
        this.previous = value;
        return;
      }

      if (
        this.quote
          ? raw === this.quote
          : /^[\r\n"']$/.test(value) || (!this.cookieHeader && /^[\s,;}\]]$/.test(value))
      ) {
        if (
          this.field.endsWith("authorization") &&
          this.firstWord &&
          /^[ \t\r\n]$/.test(value) &&
          /^(bearer|basic|token|digest)$/i.test(this.scheme)
        ) {
          this.firstWord = false;
          this.afterScheme = true;
          if (/^[\r\n]$/.test(value)) {
            this.continuation = [];
          }

          return;
        }

        if (this.quote && cookie) {
          // A quoted cookie name can be followed by its equals sign.
          this.quote = "";
          this.mode = "cookieGap";
          this.output += raw;
          return;
        }

        this.mode = "plain";
        if ((this.quote && !this.firstWord) || (value === "]" && this.scheme === "[REDACTED")) {
          return;
        }
      } else {
        if (this.scheme.length < 16) {
          this.scheme += value;
        }

        return;
      }
    }

    if (this.mode === "separator" && this.fieldSuffix && /^[a-z0-9_.-]$/i.test(value)) {
      this.bareLabel = false;
    } else if (this.mode === "separator") {
      this.output += this.pending.map((unit) => unit.raw).join("");
      this.pending = [];
      this.fieldSuffix = false;
      const whitespace = this.separated ? /^[ \t\r\n]$/ : /^[ \t]$/;
      if (this.quote ? raw === this.quote : whitespace.test(value) || /^["':=]$/.test(value)) {
        if (this.quote) {
          this.mode = "plain";
        } else if (value === ":" || value === "=") {
          if (!this.separated) {
            this.cookieHeader =
              value === ":" && (this.field === "cookie" || this.field === "set-cookie");
          }

          this.separated = true;
        } else if (this.separated && (value === '"' || value === "'")) {
          this.quote = raw;
        } else if (this.separated && /^[\r\n]$/.test(value)) {
          this.continuation = [];
        } else if (this.bareLabel && /^[ \t]$/.test(value)) {
          this.spaced = true;
        } else if (this.bareLabel && this.spaced) {
          this.separated = true;
          this.quote = raw;
        }

        this.output += raw;
        this.previous = value;
        return;
      }

      const looseValue = this.bareLabel && this.lineLabel && this.spaced;
      if ((this.separated || looseValue) && (this.quote || !/^[\r\n,;}\]]$/.test(value))) {
        this.output += "[REDACTED]";
        this.mode = "value";
        this.scheme = value;
        this.firstWord = true;
        this.afterScheme = false;
        return;
      }

      this.mode = "plain";
    }

    if (!this.pending.length) {
      this.pendingAtLineStart = this.lineStart;
    }

    this.pending.push({ raw, value });
    while (this.pending.length) {
      const text = this.pending
        .map((unit) => unit.value)
        .join("")
        .toLowerCase();

      const insideWord = /[a-z0-9_]/i.test(this.previous);

      const candidates =
        this.mode === "separator" ? (insideWord ? [] : tokens) : insideWord ? fields : prefixes;

      if (candidates.includes(text) && tokens.includes(text)) {
        this.output += "[REDACTED]";
        this.pending = [];
        this.mode = "token";
        return;
      }

      if (candidates.includes(text) && fields.includes(text)) {
        this.output += this.pending.map((unit) => unit.raw).join("");
        this.pending = [];
        this.field = text;
        this.previous = text.at(-1)!;
        this.bareLabel = !insideWord;
        this.lineLabel = this.pendingAtLineStart;
        this.spaced = false;
        this.separated = false;
        this.fieldSuffix = true;
        this.quote = "";
        this.mode = "separator";
        return;
      }

      if (candidates.some((prefix) => prefix.startsWith(text))) {
        return;
      }

      const unit = this.pending.shift()!;
      this.output += unit.raw;
      if (unit.value) {
        this.previous = unit.value;
        this.pendingAtLineStart = atLineStart(this.pendingAtLineStart, unit.value);
      }
    }
  };

  push = (chunk: string) => {
    const text = this.input + chunk;
    this.input = "";
    this.output = "";
    let offset = 0;
    while (offset < text.length) {
      if (this.mode === "plain" && !this.pending.length && !this.osc) {
        plainSpan.lastIndex = offset;
        const ordinary = plainSpan.exec(text)?.[0];
        if (ordinary) {
          this.output += ordinary;
          this.previous = ordinary.at(-1)!;
          this.lineStart = atLineStart(this.lineStart, ordinary);
          offset = plainSpan.lastIndex;
          continue;
        }
      }

      const remaining = text.slice(offset);
      if (this.osc || remaining.startsWith("\x1b]")) {
        const end = remaining.search(/\x07|\x1b\\/);
        if (end < 0) {
          this.osc = true;
          // Keep only a possible split ESC terminator, never OSC payload.
          this.input = remaining.endsWith("\x1b") ? "\x1b" : "";
          break;
        }

        this.osc = false;
        offset += end + (remaining[end] === "\x07" ? 1 : 2);
        continue;
      }

      if (remaining[0] === "\x1b") {
        const ansi = remaining.match(/^\x1b\[[0-?]*[ -/]*[@-~]/)?.[0];
        if (ansi) {
          this.consume(ansi, "");
          offset += ansi.length;
          continue;
        }

        if (remaining.length < 256 && (remaining.length === 1 || remaining.startsWith("\x1b["))) {
          this.input = remaining;
          break;
        }

        offset += Math.min(remaining.length, remaining.startsWith("\x1b[") ? 256 : 2);
        continue;
      }

      if (remaining[0] === "\\") {
        const length = remaining[1] === "u" ? 6 : remaining[1] === "x" ? 4 : 2;
        if (remaining.length < length) {
          this.input = remaining;
          break;
        }

        const escaped = remaining.slice(0, length);
        if (/^\\u[\da-f]{4}$/i.test(escaped) || /^\\x[\da-f]{2}$/i.test(escaped)) {
          const decoded = String.fromCharCode(parseInt(escaped.slice(2), 16));
          this.consume(escaped, decoded);
          this.lineStart = atLineStart(this.lineStart, decoded);
          offset += length;
          continue;
        }

        if (length === 2) {
          const code = escaped[1] ?? "";
          const value = ({ n: "\n", r: "\r", t: "\t" } as Record<string, string>)[code] || code;

          this.consume(escaped, value);
          this.lineStart = atLineStart(this.lineStart, value);
          offset += 2;
          continue;
        }
      }

      const point = text.codePointAt(offset)!;
      if (point >= 0xd800 && point <= 0xdbff && offset + 1 === text.length) {
        this.input = text[offset] ?? "";
        break;
      }

      const value = String.fromCodePoint(point);
      this.consume(value, value);
      this.lineStart = atLineStart(this.lineStart, value);
      offset += value.length;
    }

    return this.output;
  };

  finish = (preserveIncomplete = false) => {
    // An unresolved token/key/escape prefix is never flushed as raw text.
    this.output = "";
    this.flushContinuation();

    const tail =
      this.output +
      (preserveIncomplete
        ? this.pending.map((unit) => unit.raw).join("") + this.input
        : this.pending.length || this.input
          ? "[REDACTED]"
          : "");

    this.pending = [];
    this.input = "";
    this.mode = "plain";
    this.osc = false;
    return tail;
  };
}
