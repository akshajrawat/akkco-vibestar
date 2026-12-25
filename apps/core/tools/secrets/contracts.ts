import { z } from "zod";

// Names that change how shells, interpreters, Git, or Vibestar itself behave.
const reservedNames = new Set([
  "BASH_ENV",
  "BASHOPTS",
  "CDPATH",
  "CLASSPATH",
  "CURL_CA_BUNDLE",
  "DISPLAY",
  "EDITOR",
  "ENV",
  "GEM_HOME",
  "GEM_PATH",
  "GLOBIGNORE",
  "HISTFILE",
  "HOME",
  "HOSTALIASES",
  "IFS",
  "JAVA_TOOL_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "LANG",
  "LANGUAGE",
  "LOGNAME",
  "MAIL",
  "NODE_EXTRA_CA_CERTS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "OLDPWD",
  "PAGER",
  "PATH",
  "PERL5LIB",
  "PERL5OPT",
  "PERLLIB",
  "PROMPT_COMMAND",
  "PS1",
  "PS2",
  "PS4",
  "PWD",
  "REQUESTS_CA_BUNDLE",
  "RUBYLIB",
  "RUBYOPT",
  "SHELL",
  "SHELLOPTS",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "TZ",
  "USER",
  "VIRTUAL_ENV",
  "VISUAL",
  "WAYLAND_DISPLAY",
  "_JAVA_OPTIONS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

const reservedPrefixes = [
  "BASH_FUNC_",
  "CLAUDE_",
  "DBUS_",
  "DYLD_",
  "GIT_",
  "LC_",
  "LD_",
  "NPM_CONFIG_",
  "PYTHON",
  "SSH_",
  "VIBESTAR_",
  "XDG_",
];

export const SecretEnvVarSchema = z
  .string()
  .max(128)
  .regex(/^[A-Z_][A-Z0-9_]*$/, "Use an uppercase environment variable name.")
  .refine(
    (name) =>
      !reservedNames.has(name) && !reservedPrefixes.some((prefix) => name.startsWith(prefix)),
    "This environment variable name is reserved.",
  );

/** A single-line value; short values are refused because masking them would corrupt output. */
export const SecretValueSchema = z
  .string()
  .min(4, "Secrets must be at least 4 characters.")
  .max(8192, "Secrets must be at most 8192 characters.")
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Secrets must be a single line.");

export const SecretRequestInputSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  env_var: SecretEnvVarSchema,
});

/** What the chat shows; it never carries the secret value. */
export interface SecretRequest {
  id: string;
  reason: string;
  env_var: string;
  created_at: string;
}

export const SecretRespondSchema = z.strictObject({
  request_id: z.string().uuid(),
  /** Omitted when the user denies the request. */
  secret: SecretValueSchema.optional(),
});
