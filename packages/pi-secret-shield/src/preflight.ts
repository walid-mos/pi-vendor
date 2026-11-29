// Match known credential paths and explicit access in shell text, including quoted SSH arguments and heredocs.
const CREDENTIAL_FILE = String.raw`(?:logins\.json(?:\.bak)?|caller-keys\.json(?:\.bak)?|mcp-signins\.json(?:\.bak)?|(?:\.codex|\.pi/agent)/auth\.json|\.claude/\.credentials\.json|\.aws/credentials|\.ssh/id_[\w-]+|\.netrc|\.git-credentials|\.config/gh/hosts\.ya?ml)`;
const CREDENTIAL_PATH = new RegExp(`(?:^|/)${CREDENTIAL_FILE}$`, "i");
const CREDENTIAL_OPERAND = new RegExp(`(?:^|[\\s/"'\\x60:=(])${CREDENTIAL_FILE}(?=$|[\\s"'\\x60:;,|&)>\\]])`, "i");
const ENV_FILE = /(?:^|\/)\.env(?:\..+)?$/i;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:example|sample|template|dist|defaults)$/i;

const VALUE_COMMAND = /(?:^|[\s/"'`;&|(])(?:infisical\s+(?:(?:sm|secrets-manager)\s+)?secrets(?:\s+(?:get|export)\b|(?=\s*(?:$|[;|&'"`)])))|doppler\s+secrets\b|pi\s+auth\s+print-(?:api-key|bearer-token)\b|claude\s+setup-token\b|magpie\s+(?:daemon\s+web\b|accounts\s+export\b|gateway-key\s+(?:list|add|rotate|issue)\b))/i;
const HELP_COMMAND = /^\s*(?:infisical(?:\s+(?:sm|secrets-manager))?\s+secrets(?:\s+(?:get|export))?|doppler\s+secrets|pi\s+auth\s+print-(?:api-key|bearer-token)|claude\s+setup-token|magpie\s+(?:daemon\s+web|accounts\s+export|gateway-key\s+(?:list|add|rotate|issue)))\s+(?:-h|--help)\s*$/i;
const PI_AUTH_CREDENTIALS = /(?:^|[\s/"'`;&|(])pi\s+auth\s+check\b[^\n;|&]*[\s"']--credentials(?=$|[\s="'`;&|)])/i;
const ENV_DUMP = /(?:^|[;|&\n'"`(])\s*(?:(?:[^\s;|&'"`]*\/)?printenv\b(?!\s+--help\b)|(?:env|export|set)\s*(?=$|[;|&\n'"`)]))/m;
const ENV_READ = /(?:^|[\s/;|&'"`(])(?:cat|head|tail|less|more|grep|rg)\b[^\n;|&]*[\s/"']\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults\b)[\w.-]+)?(?=$|[\s;|&'"`])/m;

export function isProtectedPath(path: string): boolean {
  return CREDENTIAL_PATH.test(path) || /(?:^|\/)\.gnupg\//i.test(path) || (ENV_FILE.test(path) && !ENV_TEMPLATE.test(path));
}

export function isDangerousBashCommand(command: string): boolean {
  return CREDENTIAL_OPERAND.test(command) || PI_AUTH_CREDENTIALS.test(command) || ENV_DUMP.test(command) || ENV_READ.test(command) ||
    (VALUE_COMMAND.test(command) && !HELP_COMMAND.test(command));
}
