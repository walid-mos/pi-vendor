import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// The values the shield knows locally: it masks them in every output, whatever command printed them.
// Commands that only read attributes (names, presence, size) therefore run unchanged.

export interface KnownValue {
  value: string;
  replacement: string;
}

const MAX_SOURCE_BYTES = 1024 * 1024;
const SECRET_FIELD = /key|token|secret|pass|refresh|access|auth|cred|session|cookie|private|signature|bearer|otp/i;
const SECRET_VARIABLE = /TOKEN|SECRET|PASSW|PRIVATE_KEY|API_?KEY|CREDENTIAL|ACCESS_KEY|SESSION_KEY/i;
const METADATA_SUFFIX = /_(?:FILE|PATH|DIR|URL|NAME|ID|TTL|SECONDS|VALUES|MODE|ENABLED|TYPE)$/i;
const ENV_FILE = /^\.env(?:\..+)?$/i;
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template|dist|defaults)$/i;

export function isEnvFile(path: string): boolean {
  return ENV_FILE.test(basename(path)) && !ENV_TEMPLATE.test(basename(path));
}

/**
 * True for text that reads as a name (a provider, a field, an email, a path) rather than an opaque value:
 * its words, split at separators, case changes and digits, are short and not fragmented like random data.
 */
export function nameLike(text: string): boolean {
  if (text.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9 ._@:/+-]*$/.test(text)) return false;
  const words = text.split(/[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/).filter(Boolean);
  if (!words.length) return false;
  const shortWords = words.every((word) => word.length <= (/^\d+$/.test(word) ? 8 : 16));
  return shortWords && words.join("").length / words.length >= 3;
}

/** The credential files at their standard locations, whose values are loaded and masked. */
export function credentialFiles(): string[] {
  const home = homedir();
  const config = join(home, ".config");
  const magpie = ["logins.json", "caller-keys.json", "mcp-signins.json"].flatMap((name) =>
    [join(config, "magpie", name), join(config, "magpie", `${name}.bak`)]);
  return [...new Set([
    join(getAgentDir(), "auth.json"),
    join(home, ".pi", "agent", "auth.json"),
    join(home, ".codex", "auth.json"),
    join(home, ".claude", ".credentials.json"),
    join(home, ".aws", "credentials"),
    join(home, ".netrc"),
    join(home, ".git-credentials"),
    join(config, "gh", "hosts.yml"),
    join(config, "gh", "hosts.yaml"),
    ...magpie,
  ])];
}

function readSource(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return undefined;
    if (stat.size > MAX_SOURCE_BYTES) throw new Error(`Credential file ${path} exceeds the 1 MiB scan limit.`);
    return readFileSync(path, "utf8");
  } catch (error) {
    // An absent file holds nothing to mask. Any other failure stops the output from being released.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

function opaqueToken(value: string): boolean {
  return value.length >= 16 && !/\s/.test(value) && !nameLike(value);
}

function secretValue(field: string, value: string): boolean {
  if (/^(?:true|false|null|\d+)$/i.test(value)) return false;
  // Under a neutral name, only a token counts: long, without spaces, and not readable as a name.
  return (value.length >= 8 && SECRET_FIELD.test(field)) || opaqueToken(value);
}

// Scan JSON string literals directly, so a file that is not valid JSON is still covered.
// A literal followed by a colon is a key; the other literals are values of the last key.
function collectJson(text: string, out: string[]) {
  let field = "";
  for (const [, literal, colon] of text.matchAll(/"((?:[^"\\]|\\.)*)"\s*(:)?/g)) {
    if (colon) {
      field = literal;
      if (opaqueToken(literal)) out.push(literal);
    } else if (secretValue(field, literal)) {
      out.push(literal);
    }
  }
}

function collectPrivateKey(text: string, out: string[]) {
  if (!/-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----/.test(text)) return;
  for (const line of text.split(/\r?\n/)) if (line.trim().length >= 16 && !line.startsWith("-----")) out.push(line.trim());
}

function collectText(text: string, out: string[]) {
  if (/-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----/.test(text)) return collectPrivateKey(text, out);
  for (const line of text.split(/\r?\n/)) {
    for (const url of line.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:([^@\s/]+)@/gi)) if (url[1].length >= 4) out.push(url[1]);
    const netrc = line.match(/\bpassword\s+(\S+)/);
    if (netrc) out.push(netrc[1]);
    const assignment = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_.-]+)\s*[:=]\s*["']?(.*?)["']?\s*$/);
    if (assignment && secretValue(assignment[1], assignment[2])) out.push(assignment[2]);
  }
}

function fileValues(path: string, out: string[]) {
  const text = readSource(path);
  if (text === undefined) return;
  if (/\.json(?:\.bak)?$/i.test(path)) return collectJson(text, out);
  if (isEnvFile(path)) {
    for (const [name, value] of Object.entries(parseEnv(text))) if (value && secretValue(name, value)) out.push(value);
  }
  collectText(text, out);
}

export function sshKeyFiles(): string[] {
  const directory = join(homedir(), ".ssh");
  try {
    return readdirSync(directory)
      .filter((name) => !/\.pub$|^(?:known_hosts|authorized_keys|config)/.test(name))
      .map((name) => join(directory, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function envFiles(directory: string): string[] {
  try {
    return readdirSync(directory).filter(isEnvFile).map((name) => join(directory, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  }
}

/** Dotenv files a shell command names, resolved against its working directory. */
export function commandEnvFiles(command: string, cwd: string): string[] {
  const paths = [...command.matchAll(/(?:^|[\s"'`=(<])([^\s"'`;|&()<>]*\.env(?:\.[\w.-]+)?)(?=$|[\s"'`;|&)>])/g)].map((match) => match[1]);
  return paths.filter(isEnvFile).map((path) => resolve(cwd, path.replace(/^~(?=\/)/, homedir())));
}

function environmentValues(): string[] {
  return Object.entries(process.env).flatMap(([name, value]) => {
    if (!value || value.length < 8 || /^(?:[/~]|true$|false$|\d+$)/i.test(value)) return [];
    const secretName = SECRET_VARIABLE.test(name) && !METADATA_SUFFIX.test(name);
    return secretName || opaqueToken(value) ? [value] : [];
  });
}

/** Every value to mask for an output produced in `cwd`, longest first so a value never hides inside a shorter one. */
export function knownValues(cwd = process.cwd(), extraFiles: string[] = []): KnownValue[] {
  const files: string[] = [];
  for (const path of [...credentialFiles(), ...envFiles(cwd), ...extraFiles]) fileValues(path, files);
  // Other files of ~/.ssh (notes, backups of its config) are not credentials: only private keys are read there.
  for (const path of sshKeyFiles()) {
    const text = readSource(path);
    if (text !== undefined) collectPrivateKey(text, files);
  }
  const known = new Map<string, string>();
  for (const value of files) known.set(value, "[REDACTED_CREDENTIAL_VALUE]");
  for (const value of environmentValues()) if (!known.has(value)) known.set(value, "[REDACTED_ENVIRONMENT_VALUE]");
  return [...known].map(([value, replacement]) => ({ value, replacement })).sort((left, right) => right.value.length - left.value.length);
}
