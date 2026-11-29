import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { credentialFiles } from "./known-values.ts";

// Local credential files at their standard locations need no block: their values are masked in every output,
// so commands that read their attributes (names, presence, size) run. Blocked instead: commands whose values
// the shield cannot know locally, which are another machine's files and environment, credential files elsewhere,
// and the commands that exist to print a secret.
const CREDENTIAL_FILE = String.raw`(?:logins\.json(?:\.bak)?|caller-keys\.json(?:\.bak)?|mcp-signins\.json(?:\.bak)?|(?:\.codex|\.pi/agent)/auth\.json|\.claude/\.credentials\.json|\.aws/credentials|\.ssh/id_[\w-]+|\.netrc|\.git-credentials|\.config/gh/hosts\.ya?ml)`;
const CREDENTIAL_PATH = new RegExp(`(?:^|/)${CREDENTIAL_FILE}$`, "i");
const CREDENTIAL_OPERAND = new RegExp(`(?:^|[\\s/"'\\x60:=(])${CREDENTIAL_FILE}(?=$|[\\s"'\\x60:;,|&)>\\]])`, "i");
const CREDENTIAL_TOKEN = new RegExp(`(?:^|[\\s"'\\x60:=(<])([^\\s"'\\x60:=;|&()<>]*?${CREDENTIAL_FILE})(?=$|[\\s"'\\x60:;,|&)>\\]])`, "gi");
const REMOTE = /(?:^|[\s;|&(`'"])(?:ssh|scp|sftp|rsync|mosh|hc|docker|podman|kubectl|lxc|incus|pct)(?=\s)/;
const ENV_MENTION = /(?:^|[\s/"'`=(<])\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults\b)[\w.-]+)?(?=$|[\s;|&'"`)>])/m;
const ENV_FILE = /(?:^|\/)\.env(?:\..+)?$/i;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:example|sample|template|dist|defaults)$/i;

const VALUE_COMMAND = /(?:^|[\s/"'`;&|(])(?:infisical\s+(?:(?:sm|secrets-manager)\s+)?secrets(?:\s+(?:get|export)\b|(?=\s*(?:$|[;|&'"`)])))|doppler\s+secrets\b|pi\s+auth\s+print-(?:api-key|bearer-token)\b|claude\s+setup-token\b|magpie\s+(?:daemon\s+web\b|accounts\s+export\b|gateway-key\s+(?:list|add|rotate|issue)\b))/i;
const HELP_COMMAND = /^\s*(?:infisical(?:\s+(?:sm|secrets-manager))?\s+secrets(?:\s+(?:get|export))?|doppler\s+secrets|pi\s+auth\s+print-(?:api-key|bearer-token)|claude\s+setup-token|magpie\s+(?:daemon\s+web|accounts\s+export|gateway-key\s+(?:list|add|rotate|issue)))\s+(?:-h|--help)\s*$/i;
const PI_AUTH_CREDENTIALS = /(?:^|[\s/"'`;&|(])pi\s+auth\s+check\b[^\n;|&]*[\s"']--credentials(?=$|[\s="'`;&|)])/i;
// On another machine, an environment dump is an argument of ssh (or hc, docker...), not the start of a command.
const REMOTE_ENV_DUMP = /(?<![\w./-])(?:printenv|env|set|export\s+-p|declare\s+-[a-z]*x[a-z]*)(?![\w.-])|\bos\.environ\b|\bprocess\.env\b/;

export function isProtectedPath(path: string): boolean {
  return CREDENTIAL_PATH.test(path) || /(?:^|\/)\.gnupg\//i.test(path) || (ENV_FILE.test(path) && !ENV_TEMPLATE.test(path));
}

// A credential path counts as local and standard only when it resolves to one of the files whose values are masked.
function unknownCredentialPath(command: string, cwd: string): boolean {
  const standard = new Set(credentialFiles());
  // Every private key in ~/.ssh is loaded, so any path there is standard, including a key that does not exist.
  const ssh = join(homedir(), ".ssh");
  return [...command.matchAll(CREDENTIAL_TOKEN)].some(([, token]) => {
    const path = token.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, homedir());
    if (path.includes("$")) return true;
    const absolute = resolve(cwd, path);
    return !standard.has(absolute) && dirname(absolute) !== ssh;
  });
}

export function isDangerousBashCommand(command: string, cwd = process.cwd()): boolean {
  if (VALUE_COMMAND.test(command) && !HELP_COMMAND.test(command)) return true;
  if (PI_AUTH_CREDENTIALS.test(command)) return true;
  if (REMOTE.test(command)) return CREDENTIAL_OPERAND.test(command) || REMOTE_ENV_DUMP.test(command) || ENV_MENTION.test(command);
  return CREDENTIAL_OPERAND.test(command) && unknownCredentialPath(command, cwd);
}
