import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { credentialFiles } from "./known-values.ts";
import { analyseCommand, CREDENTIAL_FILE, CREDENTIAL_OPERAND, legacyRemoteRule, mentionsRemote } from "./shell-analysis.ts";

// Local credential files at their standard locations need no block: their values are masked in every output,
// so commands that read their attributes (names, presence, size) run. Blocked instead: commands whose values
// the shield cannot know locally, which are another machine's files and environment, credential files elsewhere,
// and the commands that exist to print a secret. What runs elsewhere is read from the command's syntax
// (shell-analysis.ts); a command it cannot read keeps the text rule.
const CREDENTIAL_PATH = new RegExp(`(?:^|/)${CREDENTIAL_FILE}$`, "i");
const CREDENTIAL_TOKEN = new RegExp(`(?:^|[\\s"'\\x60:=(<])([^\\s"'\\x60:=;|&()<>]*?${CREDENTIAL_FILE})(?=$|[\\s"'\\x60:;,|&)>\\]])`, "gi");
const ENV_FILE = /(?:^|\/)\.env(?:\..+)?$/i;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:example|sample|template|dist|defaults)$/i;

const VALUE_COMMAND = /(?:^|[\s/"'`;&|(])(?:infisical\s+(?:(?:sm|secrets-manager)\s+)?secrets(?:\s+(?:get|export)\b|(?=\s*(?:$|[;|&'"`)])))|doppler\s+secrets\b|pi\s+auth\s+print-(?:api-key|bearer-token)\b|claude\s+setup-token\b|magpie\s+(?:daemon\s+web\b|accounts\s+export\b|gateway-key\s+(?:list|add|rotate|issue)\b))/i;
const HELP_COMMAND = /^\s*(?:infisical(?:\s+(?:sm|secrets-manager))?\s+secrets(?:\s+(?:get|export))?|doppler\s+secrets|pi\s+auth\s+print-(?:api-key|bearer-token)|claude\s+setup-token|magpie\s+(?:daemon\s+web|accounts\s+export|gateway-key\s+(?:list|add|rotate|issue)))\s+(?:-h|--help)\s*$/i;
const PI_AUTH_CREDENTIALS = /(?:^|[\s/"'`;&|(])pi\s+auth\s+check\b[^\n;|&]*[\s"']--credentials(?=$|[\s="'`;&|)])/i;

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

export type BashVerdict =
  | { kind: "allow" }
  | { kind: "block"; reason: "secret-command" | "remote-environment" | "remote-file" | "unanalysed" | "credential-location" };

// Short and fixed: a refusal never echoes the command or a value from it.
export const BLOCK_REASONS: Record<Extract<BashVerdict, { kind: "block" }>["reason"], string> = {
  "secret-command": "Command blocked because it runs a command that prints a secret. Use pi auth check for provider status, or the Infisical skill for vault inventory and runtime injection.",
  "remote-environment": "Command blocked because it can print environment values of another machine, container or hc terminal, which the shield cannot mask.",
  "remote-file": "Command blocked because it can print the contents of a credential or .env file on another machine. There, only file names, counts, a status or an in-place sed substitution are allowed; run other commands in a separate call.",
  "unanalysed": "Command blocked because its shell syntax could not be analysed (an expansion, input or option the shield cannot read) and it names a remote command with an environment, .env or credential word.",
  "credential-location": "Command blocked because it reads a credential file outside its standard location, whose values the shield cannot mask. Local credential files at their standard locations stay readable with their values masked.",
};

const ALLOW: BashVerdict = { kind: "allow" };

export async function bashVerdict(command: string, cwd = process.cwd()): Promise<BashVerdict> {
  if (VALUE_COMMAND.test(command) && !HELP_COMMAND.test(command)) return { kind: "block", reason: "secret-command" };
  if (PI_AUTH_CREDENTIALS.test(command)) return { kind: "block", reason: "secret-command" };
  if (!mentionsRemote(command)) {
    return CREDENTIAL_OPERAND.test(command) && unknownCredentialPath(command, cwd) ? { kind: "block", reason: "credential-location" } : ALLOW;
  }
  const { findings, localText } = await analyseCommand(command);
  if (findings.has("remote-environment")) return { kind: "block", reason: "remote-environment" };
  if (findings.has("remote-file")) return { kind: "block", reason: "remote-file" };
  // The text rule the shield applied before the analysis, unchanged for the commands the analysis cannot read.
  if (findings.has("unanalysed")) return legacyRemoteRule(command) ? { kind: "block", reason: "unanalysed" } : ALLOW;
  return CREDENTIAL_OPERAND.test(localText) && unknownCredentialPath(localText, cwd) ? { kind: "block", reason: "credential-location" } : ALLOW;
}
