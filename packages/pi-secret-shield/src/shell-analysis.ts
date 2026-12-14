import { basename } from "node:path";
import { parse, ParseError } from "../../sh-syntax/lib/index.js";
import type { Command, DeclClause, File, Redirect, Stmt, Word, WordPart } from "../../sh-syntax/lib/ast-types.js";

// What a Bash command runs locally or remotely, read from its syntax with the vendored sh-syntax parser (mvdan/sh):
// command positions, quotes, pipelines, redirections, substitutions,
// heredocs, and the commands that launchers run (sudo, env, bash -c, ssh, docker exec, hc run...). Nothing is executed
// and no expansion is guessed: a command whose effect depends on a value known only at run time, an option this file
// does not know, or text the parser rejects makes the whole analysis "unanalysed".

/** Why a command is refused. */
export type Finding = "secret-command" | "remote-environment" | "remote-file" | "unanalysed";

export interface Analysis {
  findings: Set<Finding>;
  /** The raw text of the words run on this machine and of their heredocs, for the local credential-path rule. */
  localText: string;
}

export const CREDENTIAL_FILE = String.raw`(?:logins\.json(?:\.bak)?|caller-keys\.json(?:\.bak)?|mcp-signins\.json(?:\.bak)?|(?:\.codex|\.pi/agent)/auth\.json|\.claude/\.credentials\.json|\.aws/credentials|\.ssh/id_[\w-]+|\.netrc|\.git-credentials|\.config/gh/hosts\.ya?ml)`;
// A word naming a file whose values the shield cannot know on another machine: a credential file or a dotenv file.
const SENSITIVE_WORD = new RegExp(String.raw`(?<![\w.-])(?:${CREDENTIAL_FILE}(?![\w.-])|\.env(?![\w-])(?!\.(?:example|sample|template|dist|defaults)(?![\w.-])))`, "i");
const ENVIRON_FILE = /\/proc\/[^\s/]+\/environ\b/;
// In the program text of an interpreter, a word that can print the environment.
const SCRIPT_ENVIRONMENT = /(?<![\w./-])(?:printenv|env|set|export\s+-p|declare\s+-[a-z]*x[a-z]*)(?![\w.-])|\bos\.environ\b|\bprocess\.env\b|\bENVIRON\b|\$ENV\b|%ENV\b|\bENV\[|\bgetenv\b/;
// In the arguments of an unknown tool, which may run them as a command (watch, su -c, a wrapper script): env with
// nothing after it, printenv, or an environment API. Not set, which is also an ordinary subcommand name.
const TOOL_ENVIRONMENT = /(?<![\w./-])printenv(?![\w.-])|(?<![\w./=-])env(?=\s*(?:$|[;&|)]))|\bos\.environ\b|\bprocess\.env\b/;
const INTERPRETER = /^(?:python[\d.]*|node(?:js)?|deno|bun|perl[\d.]*|ruby[\d.]*|php[\d.]*|g?awk|mawk|nawk|jq|lua[\d.]*|tclsh|osascript|Rscript|source|\.)$/;
const LEGACY_INFISICAL = /(?:^|[\s/"'`;&|(])infisical\s+(?:(?:sm|secrets-manager)\s+)?(?:export\b|secrets(?:\s+(?:get|export)\b|(?=\s*(?:$|[;|&'"`)]))))/i;
const REMOTE_WORD = /(?:^|[\s;|&(`'"])(?:ssh|scp|sftp|rsync|mosh|hc|docker|podman|kubectl|lxc|incus|pct)(?=\s)/;
export const CREDENTIAL_OPERAND = new RegExp(`(?:^|[\\s/"'\\x60:=(])${CREDENTIAL_FILE}(?=$|[\\s"'\\x60:;,|&)>\\]])`, "i");
const LEGACY_DOTENV = /(?:^|[\s/"'`=(<])\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults\b)[\w.-]+)?(?=$|[\s;|&'"`)>])/m;
const LEGACY_ENVIRONMENT = /(?<![\w./-])(?:printenv|env|set|export\s+-p|declare\s+-[a-z]*x[a-z]*)(?![\w.-])|\bos\.environ\b|\bprocess\.env\b/;

// Programs treated as data readers or ordinary utilities by the remote environment heuristic.
const DATA = new Set([
  "cd", "pwd", "true", "false", ":", "exit", "return", "set", "unset", "shift", "wait", "umask", "shopt", "sleep",
  "read", "echo", "printf", "test", "[", "ls", "stat", "wc", "du", "df", "file", "find", "grep", "egrep", "fgrep", "rg", "sed",
  "cat", "head", "tail", "less", "more", "sort", "uniq", "cut", "tr", "tee", "diff", "cmp", "comm", "paste", "column",
  "nl", "rev", "od", "xxd", "hexdump", "strings", "base64", "sha256sum", "sha1sum", "md5sum", "shasum", "mkdir",
  "rmdir", "touch", "chmod", "chown", "cp", "mv", "rm", "ln", "install", "mktemp", "basename", "dirname", "realpath",
  "readlink", "tar", "gzip", "gunzip", "zip", "unzip", "git", "curl", "wget", "systemctl", "journalctl", "service",
  "ps", "kill", "pkill", "pgrep", "date", "hostname", "whoami", "id", "uname", "uptime", "free", "which", "type",
  "ss", "netstat", "ip", "ping", "dig", "nslookup",
]);
// These commands treat literal Infisical text in arguments or stdin as data. Shell substitutions are analysed separately.
const LITERAL_TEXT = new Set(["cat", "echo", "egrep", "fgrep", "grep", "printf"]);
// Commands that print nothing, whatever their operands: in a remote call that names a sensitive file they run as is.
const SILENT = new Set(["cd", "pwd", "true", "false", ":", "exit", "return", "sleep", "test", "["]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
// ssh -o keys that neither run a command nor load code, lowercased.
const SSH_OPTIONS = new Set([
  "addressfamily", "batchmode", "bindaddress", "checkhostip", "ciphers", "clearallforwardings", "compression",
  "connectionattempts", "connecttimeout", "controlmaster", "controlpath", "controlpersist", "exitonforwardfailure",
  "forwardagent", "forwardx11", "globalknownhostsfile", "hashknownhosts", "hostkeyalgorithms", "hostkeyalias",
  "hostname", "identitiesonly", "identityfile", "ipqos", "kbdinteractiveauthentication", "kexalgorithms", "loglevel",
  "macs", "numberofpasswordprompts", "passwordauthentication", "port", "preferredauthentications", "proxyjump",
  "pubkeyauthentication", "requesttty", "sendenv", "serveralivecountmax", "serveraliveinterval", "setenv",
  "stricthostkeychecking", "tcpkeepalive", "updatehostkeys", "user", "userknownhostsfile", "verifyhostkeydns",
]);

interface Arg {
  /** The word after quote removal, or undefined when it holds an expansion or an unquoted glob. */
  value?: string;
  /** The literal parts only, for spotting file names. */
  text: string;
  /** The source of the word, as written. */
  raw: string;
}

type Stdin = { kind: "none" } | { kind: "text"; text: string } | { kind: "unknown" };
const NO_STDIN: Stdin = { kind: "none" };
const UNKNOWN_STDIN: Stdin = { kind: "unknown" };

interface RemoteRoot {
  sensitive: boolean;
  unconstrained: boolean;
}

interface Frame {
  /** Set when the commands run in another environment: another machine, a container or an hc terminal. */
  remote?: RemoteRoot;
}

/** A node or a list of nodes of the syntax tree, for the walks that look for statements, words and substitutions. */
type Tree = { readonly type?: unknown };

function isTree(value: unknown): value is Tree {
  return typeof value === "object" && value !== null;
}

function children(node: Tree): unknown[] {
  if (Array.isArray(node)) return node as unknown[];
  return Object.entries(node).filter(([key]) => key !== "comments" && key !== "lastComments").map(([, value]) => value);
}

interface OptionSpec {
  /** Short options without a value. */
  flags: string;
  /** Short options that take a value. */
  values: string;
  /** Long options, mapped to whether they take a value. */
  long?: Record<string, boolean>;
}

interface Options {
  /** The index of the first operand. */
  next: number;
  /** The option letters and long names seen. */
  seen: Set<string>;
  /** The values given to options, by letter or long name, in order. */
  given: Map<string, Arg[]>;
}

// Reads the options of args[from...] until the first operand or "--". Returns undefined for an option the spec does
// not know or an option word that holds an expansion: what such a command runs cannot be known.
function readOptions(args: Arg[], from: number, spec: OptionSpec): Options | undefined {
  const seen = new Set<string>();
  const given = new Map<string, Arg[]>();
  const give = (name: string, arg: Arg) => given.set(name, [...(given.get(name) ?? []), arg]);
  let index = from;
  while (index < args.length) {
    const word = args[index].value;
    if (word === undefined) return args[index].text.startsWith("-") ? undefined : { next: index, seen, given };
    if (word === "--") return { next: index + 1, seen, given };
    if (!word.startsWith("-") || word === "-") return { next: index, seen, given };
    index++;
    if (word.startsWith("--")) {
      const [name, inline] = word.slice(2).split(/=(.*)/s, 2);
      const takesValue = spec.long?.[name];
      if (takesValue === undefined) return undefined;
      seen.add(name);
      if (takesValue && inline === undefined) {
        if (index >= args.length) return undefined;
        give(name, args[index++]);
      } else if (inline !== undefined) {
        give(name, { value: inline, text: inline, raw: inline });
      }
      continue;
    }
    for (let position = 1; position < word.length; position++) {
      const letter = word[position];
      seen.add(letter);
      if (spec.flags.includes(letter)) continue;
      if (!spec.values.includes(letter)) return undefined;
      const attached = word.slice(position + 1);
      if (attached) give(letter, { value: attached, text: attached, raw: attached });
      else if (index < args.length) give(letter, args[index++]);
      else return undefined;
      break;
    }
  }
  return { next: index, seen, given };
}

const INFISICAL_GLOBAL_OPTIONS = {
  flags: "hv", values: "l",
  long: { help: false, version: false, domain: true, "log-destination": true, "log-format": true,
    "log-level": true, org: true, profile: true, silent: false, telemetry: false },
};
const INFISICAL_SECRET_OPTIONS = {
  flags: INFISICAL_GLOBAL_OPTIONS.flags, values: "lefot",
  long: { ...INFISICAL_GLOBAL_OPTIONS.long, env: true, expand: false, format: true, "include-imports": false,
    output: true, "output-file": true, path: true, plain: false, projectId: true, recursive: false,
    "secret-overriding": false, tags: true, template: true, token: true },
};
const INFISICAL_NON_READING_ACTIONS = new Set(["agent-proxy", "create", "delete", "folders", "generate-example-env", "set", "update"]);

function infisicalHelp(options: Options, length: number): boolean {
  return options.next === length && !options.given.has("help") && (options.seen.has("h") || options.seen.has("help"));
}

function infisicalPrints(args: Arg[]): boolean {
  let options = readOptions(args, 1, INFISICAL_GLOBAL_OPTIONS);
  if (!options) return true;
  const namespace = args[options.next]?.value;
  if (namespace === "sm" || namespace === "secrets-manager") {
    options = readOptions(args, options.next + 1, INFISICAL_GLOBAL_OPTIONS);
    if (!options) return true;
  }
  const action = args[options.next];
  if (!action) return false;
  if (action.value === undefined) return true;
  if (action.value !== "secrets" && action.value !== "export") return false;
  const operands = readOptions(args, options.next + 1, INFISICAL_SECRET_OPTIONS);
  if (!operands) return true;
  if (infisicalHelp(operands, args.length)) return false;
  if (action.value === "export") return true;
  const verb = args[operands.next]?.value;
  if (verb === undefined) return true; // Listing is the default even when the command takes options.
  if (INFISICAL_NON_READING_ACTIONS.has(verb)) return false;
  if (verb !== "get" && verb !== "export") return true;
  const flags = readOptions(args, operands.next + 1, INFISICAL_SECRET_OPTIONS);
  return !flags || !infisicalHelp(flags, args.length);
}

function unescapeBare(text: string): string {
  return text.replace(/\\\n/g, "").replace(/\\(.)/gs, "$1");
}

function unescapeDouble(text: string): string {
  return text.replace(/\\\n/g, "").replace(/\\([$`"\\])/g, "$1");
}

// A brace or glob pattern outside quotes expands to words the parser cannot know.
const UNQUOTED_EXPANSION = /(?<!\\)[*?[]|(?<!\\)\{[^}]*(?:,|\.\.)[^}]*\}/;

function wordArg(word: Word, source: Buffer): Arg {
  let value = "";
  let text = "";
  let dynamic = false;
  const visit = (part: WordPart, quoted: boolean) => {
    if (part.type === "Lit") {
      if (!quoted && UNQUOTED_EXPANSION.test(part.value)) dynamic = true;
      const literal = quoted ? unescapeDouble(part.value) : unescapeBare(part.value);
      value += literal;
      text += literal;
    } else if (part.type === "SglQuoted") {
      if (part.dollar && part.value.includes("\\")) dynamic = true;
      value += part.value;
      text += part.value;
    } else if (part.type === "DblQuoted") {
      for (const inner of part.parts) visit(inner, true);
    } else {
      dynamic = true;
      text += " ";
    }
  };
  for (const part of word.parts) visit(part, false);
  const raw = source.subarray(word.start, word.end).toString("utf8");
  return dynamic ? { text, raw } : { value, text, raw };
}

// The body of a heredoc: literal when its delimiter is quoted (the parser then keeps the body as one literal),
// otherwise expanded like a double-quoted string, and unknown when it holds an expansion.
function heredocText(body: Word): string | undefined {
  let text = "";
  for (const part of body.parts) {
    if (part.type !== "Lit") return undefined;
    text += part.value;
  }
  return text;
}

function quotedDelimiter(redirect: Redirect): boolean {
  return !!redirect.word?.parts.some((part) => part.type !== "Lit" || part.value.includes("\\"));
}

class Analyzer {
  findings = new Set<Finding>();
  roots: RemoteRoot[] = [];
  local: string[] = [];

  async script(source: string, frame: Frame, stdin: Stdin): Promise<void> {
    let file: File;
    try {
      file = await parse(source);
    } catch (error) {
      // A command Bash would reject, or syntax mvdan/sh does not support: nothing it runs can be known.
      if (!(error instanceof ParseError)) throw error;
      this.findings.add("unanalysed");
      if (LEGACY_INFISICAL.test(source)) this.findings.add("secret-command");
      return;
    }
    const bytes = Buffer.from(source, "utf8");
    for (const stmt of file.stmts) await this.stmt(stmt, frame, stdin, bytes);
  }

  // Records a word run in this frame: a sensitive or environment file on another machine, or the raw text checked by
  // the local credential-path rule.
  record(text: string, raw: string, frame: Frame): void {
    if (!frame.remote) return void this.local.push(raw);
    if (SENSITIVE_WORD.test(text)) frame.remote.sensitive = true;
    if (ENVIRON_FILE.test(text)) this.findings.add("remote-environment");
  }

  remoteFrame(frame: Frame): Frame {
    if (frame.remote) return frame;
    const root = { sensitive: false, unconstrained: false };
    this.roots.push(root);
    return { remote: root };
  }

  async stmt(stmt: Stmt, frame: Frame, inherited: Stdin, source: Buffer): Promise<void> {
    let stdin = inherited;
    for (const redirect of stmt.redirs) {
      if (redirect.hdoc) {
        // The shell running this statement expands an unquoted heredoc, whatever command reads it: its command
        // substitutions run here.
        await this.words(redirect.hdoc, frame, source, false);
        const text = heredocText(redirect.hdoc);
        stdin = text === undefined ? UNKNOWN_STDIN : { kind: "text", text: quotedDelimiter(redirect) ? text : unescapeDouble(text) };
      } else if (redirect.op === 73 /* <<< */ && redirect.word) {
        const arg = wordArg(redirect.word, source);
        stdin = arg.value === undefined ? UNKNOWN_STDIN : { kind: "text", text: `${arg.value}\n` };
      } else if (redirect.op === 65 /* < */) {
        stdin = UNKNOWN_STDIN;
      }
      if (redirect.word) await this.words(redirect.word, frame, source, true);
    }
    const command: Command | null = stmt.cmd;
    if (!command) return;
    if (command.type === "CallExpr") {
      for (const assign of command.assigns) await this.words(assign, frame, source, true);
      for (const word of command.args) await this.words(word, frame, source, false);
      if (command.args.length) await this.argv(command.args.map((word) => wordArg(word, source)), frame, stdin);
    } else if (command.type === "DeclClause") {
      if (frame.remote && this.declarationPrints(command, source)) this.findings.add("remote-environment");
      await this.words(command, frame, source, true);
    } else if (command.type === "BinaryCmd" && (command.op === 13 || command.op === 14) /* | |& */) {
      if (command.x) await this.stmt(command.x, frame, stdin, source);
      if (command.y) await this.stmt(command.y, frame, UNKNOWN_STDIN, source);
    } else {
      await this.walk(command, frame, stdin, source);
    }
  }

  // Compound commands (if, for, while, case, blocks, functions, binary lists, tests...): their statements run here,
  // and the substitutions in their words run here too.
  async walk(node: Tree, frame: Frame, stdin: Stdin, source: Buffer): Promise<void> {
    if (node.type === "Stmt") return this.stmt(node as Stmt, frame, stdin, source);
    if (node.type === "Word") return this.words(node, frame, source, true);
    for (const child of children(node)) if (isTree(child)) await this.walk(child, frame, stdin, source);
  }

  // Runs the command and process substitutions inside a word (or any node holding words), and records the words.
  async words(node: Tree, frame: Frame, source: Buffer, record: boolean): Promise<void> {
    if ((node.type === "CmdSubst" || node.type === "ProcSubst")) {
      for (const stmt of (node as { stmts: Stmt[] }).stmts) await this.stmt(stmt, frame, NO_STDIN, source);
      return;
    }
    let inner = record;
    if (record && node.type === "Word") {
      const arg = wordArg(node as Word, source);
      this.record(arg.text, arg.raw, frame);
      inner = false;
    }
    for (const child of children(node)) if (isTree(child)) await this.words(child, frame, source, inner);
  }

  // export, declare, typeset, readonly or local that prints variables: no name to set, or -p.
  declarationPrints(command: DeclClause, source: Buffer): boolean {
    let names = 0;
    for (const assign of command.args) {
      const flag = assign.naked && !assign.name && assign.value ? wordArg(assign.value, source).value : undefined;
      if (flag === undefined) {
        names++;
      } else if (/^[-+]/.test(flag)) {
        if (flag.includes("p")) return true;
      } else {
        names++;
      }
    }
    return names === 0;
  }

  recordAll(args: Arg[], frame: Frame): void {
    for (const arg of args) this.record(arg.text, arg.raw, frame);
  }

  async argv(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const name = args[0].value;
    if (name === undefined) return this.unanalysed(args, frame);
    const program = basename(name);
    if (program.toLowerCase() === "infisical" && infisicalPrints(args)) this.findings.add("secret-command");
    switch (program) {
      case "sudo": return this.sudo(args, frame, stdin);
      case "env": return this.env(args, frame, stdin);
      case "nice": return this.launch(args, frame, stdin, { flags: "", values: "n", long: { adjustment: true } });
      case "nohup": return this.launch(args, frame, stdin, { flags: "", values: "" });
      case "stdbuf": return this.launch(args, frame, stdin, { flags: "", values: "ioe", long: { input: true, output: true, error: true } });
      case "time": return this.launch(args, frame, stdin, { flags: "p", values: "" });
      case "timeout": return this.timeout(args, frame, stdin);
      case "command": return this.command(args, frame, stdin);
      case "exec": return this.launch(args, frame, stdin, { flags: "cl", values: "a" });
      case "xargs": return this.xargs(args, frame);
      case "eval": return this.eval(args, frame, stdin);
      case "ssh": return this.ssh(args, frame, stdin);
      case "scp": case "sftp": case "rsync": return this.cliText(args, 1, frame);
      case "docker": case "podman": case "docker-compose": return this.container(args, frame, stdin);
      case "pct":
        // Here `set` is a Proxmox subcommand with numeric operands, not the shell builtin.
        if (args.length === 5 && args[1].value === "set" && /^[0-9]+$/.test(args[2].value ?? "") &&
            args[3].value === "--memory" && /^[0-9]+$/.test(args[4].value ?? "")) {
          return this.recordAll(args, frame);
        }
        return this.separated(args, frame, stdin);
      case "kubectl": case "oc": case "lxc": case "incus": return this.separated(args, frame, stdin);
      case "mosh": return this.unanalysed(args, frame);
      case "hc": return this.hc(args, frame, stdin);
      case "find": return this.find(args, frame);
    }
    if (SHELLS.has(program)) return this.shell(args, frame, stdin);
    return this.leaf(program, args, frame, stdin);
  }

  unanalysed(args: Arg[], frame: Frame): void {
    this.recordAll(args, frame);
    this.findings.add("unanalysed");
    if (LEGACY_INFISICAL.test(args.map((arg) => arg.raw).join(" "))) this.findings.add("secret-command");
  }

  // A launcher that runs the rest of its arguments as a command, after its options.
  async launch(args: Arg[], frame: Frame, stdin: Stdin, spec: OptionSpec): Promise<void> {
    const options = readOptions(args, 1, spec);
    if (!options) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next), frame);
    if (options.next < args.length) await this.argv(args.slice(options.next), frame, stdin);
  }

  async sudo(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const options = readOptions(args, 1, {
      flags: "AbEHiKknPSsBN",
      values: "uUgCDprTh",
      long: { user: true, group: true, "preserve-env": false, login: false, shell: false, "non-interactive": false, chdir: true, prompt: true },
    });
    if (!options) return this.unanalysed(args, frame);
    let next = options.next;
    while (next < args.length && /^[A-Za-z_]\w*=/.test(args[next].value ?? "")) next++;
    this.recordAll(args.slice(0, next), frame);
    if (next < args.length) return this.argv(args.slice(next), frame, stdin);
    // sudo -s or -i without a command starts a shell that reads its standard input.
    if (options.seen.has("s") || options.seen.has("i") || options.seen.has("shell") || options.seen.has("login")) {
      await this.stdinScript(frame, stdin);
    }
  }

  async env(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const spec = { flags: "i0v", values: "uC", long: { "ignore-environment": false, null: false, unset: true, chdir: true, debug: false } };
    let index = 1;
    while (index < args.length && args[index].value === "-") index++;
    const options = readOptions(args, index, spec);
    if (!options) return this.unanalysed(args, frame);
    let next = options.next;
    while (next < args.length && /^[A-Za-z_]\w*=/.test(args[next].value ?? "")) next++;
    this.recordAll(args.slice(0, next), frame);
    if (next < args.length) return this.argv(args.slice(next), frame, stdin);
    // env without a command prints the environment.
    if (frame.remote) this.findings.add("remote-environment");
  }

  async timeout(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const options = readOptions(args, 1, {
      flags: "v",
      values: "sk",
      long: { signal: true, "kill-after": true, foreground: false, "preserve-status": false, verbose: false },
    });
    if (!options || options.next + 1 >= args.length) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next + 1), frame);
    await this.argv(args.slice(options.next + 1), frame, stdin);
  }

  async command(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const options = readOptions(args, 1, { flags: "pvV", values: "" });
    if (!options) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next), frame);
    // command -v and -V only look a name up.
    if (options.seen.has("v") || options.seen.has("V")) return this.recordAll(args.slice(options.next), frame);
    if (options.next < args.length) await this.argv(args.slice(options.next), frame, stdin);
  }

  async xargs(args: Arg[], frame: Frame): Promise<void> {
    const options = readOptions(args, 1, {
      flags: "0rtxp",
      values: "nILPdasE",
      long: { null: false, "no-run-if-empty": false, verbose: false, "max-args": true, "max-procs": true, delimiter: true, "arg-file": true },
    });
    if (!options) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next), frame);
    // xargs adds the words it reads (from stdin or -a) to the command: its name is known, some of its operands are not.
    const read: Arg = { text: "", raw: "" };
    if (options.next < args.length) await this.argv([...args.slice(options.next), read], frame, NO_STDIN);
    else await this.leaf("echo", [{ value: "echo", text: "echo", raw: "echo" }, read], frame, NO_STDIN);
  }

  async eval(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const words = args.slice(1);
    if (words.some((arg) => arg.value === undefined)) return this.unanalysed(args, frame);
    await this.script(words.map((arg) => arg.value).join(" "), frame, stdin);
  }

  // A shell reads its script from -c, from a file, or from its standard input.
  async shell(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const options = readOptions(args, 1, {
      flags: "abcefhiklmnprstuvxBCEHPT",
      values: "oO",
      long: { login: false, norc: false, noprofile: false, posix: false, noediting: false, rcfile: true, "init-file": true },
    });
    if (!options) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next), frame);
    // A shell that traces (-x) writes each command with its expanded values.
    if (frame.remote && (options.seen.has("x") || options.given.get("o")?.some((arg) => arg.value === "xtrace"))) this.findings.add("remote-environment");
    if (options.seen.has("c")) {
      const script = args[options.next];
      if (!script) return this.unanalysed(args, frame);
      this.recordAll(args.slice(options.next + 1), frame);
      if (script.value === undefined) return this.unanalysed(args, frame);
      return this.script(script.value, frame, stdin);
    }
    if (options.next < args.length && !options.seen.has("s")) {
      // A script file: what it runs cannot be read here.
      return this.leaf(basename(args[0].value ?? ""), args, frame, stdin, true);
    }
    this.recordAll(args.slice(options.next), frame);
    await this.stdinScript(frame, stdin);
  }

  async stdinScript(frame: Frame, stdin: Stdin): Promise<void> {
    if (stdin.kind === "text") await this.script(stdin.text, frame, NO_STDIN);
    else if (stdin.kind === "unknown") this.findings.add("unanalysed");
  }

  // OpenSSH joins the words of the remote command with spaces, and the remote shell parses the result again.
  async ssh(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const spec = { flags: "46AaCfGgKkMNnqsTtVvXxYy", values: "BbcDEeFIiJLlmOopQRSWw" };
    // Configuration can run commands (RemoteCommand, ProxyCommand, LocalCommand, KnownHostsCommand, Match exec) or
    // load code (-I): only the -o keys listed in SSH_OPTIONS are read, and -F and -I keep the text rule.
    const before = readOptions(args, 1, spec);
    if (!before || before.next >= args.length) return this.unanalysed(args, frame);
    // Options may also follow the destination.
    const after = args[before.next + 1]?.value === "--" ? { next: before.next + 2, seen: new Set<string>() } : readOptions(args, before.next + 1, spec);
    if (!after) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, after.next), frame);
    const seen = new Set([...before.seen, ...after.seen]);
    if (seen.has("s") || seen.has("F") || seen.has("I")) return this.unanalysed(args, frame);
    const settings = [...(before.given.get("o") ?? []), ...("given" in after ? after.given.get("o") ?? [] : [])];
    if (settings.some((arg) => !SSH_OPTIONS.has(arg.value?.split(/[=\s]/, 1)[0].toLowerCase() ?? ""))) return this.unanalysed(args, frame);
    // -N, -W, -O, -G and -V run no remote command.
    if (["N", "W", "O", "G", "V"].some((letter) => seen.has(letter))) return;
    const words = args.slice(after.next);
    const remote = this.remoteFrame(frame);
    if (!words.length) return this.stdinScript(remote, stdin);
    if (words.some((arg) => arg.value === undefined)) {
      this.recordAll(words, remote);
      return void this.findings.add("unanalysed");
    }
    await this.script(words.map((arg) => arg.value).join(" "), remote, stdin);
  }

  // A remote tool whose action this analysis does not model (copies, docker run, compose config, other pct actions): the text
  // rule the shield applied before, on all of its words.
  cliText(args: Arg[], from: number, frame: Frame): void {
    this.recordAll(args, frame);
    if (frame.remote) frame.remote.unconstrained = true;
    const text = args.slice(from).map((arg) => arg.text).join(" ");
    if (LEGACY_ENVIRONMENT.test(text)) this.findings.add("remote-environment");
    if (CREDENTIAL_OPERAND.test(text) || LEGACY_DOTENV.test(text)) this.findings.add("remote-file");
  }

  // docker exec and docker compose exec pass the command as an argument vector: no shell parses it again.
  async container(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    let index = 1;
    const compose = basename(args[0].value ?? "") === "docker-compose" || args[1]?.value === "compose";
    if (compose) {
      const options = readOptions(args, basename(args[0].value ?? "") === "docker-compose" ? 1 : 2, {
        flags: "",
        values: "fp",
        long: { file: true, "project-name": true, "project-directory": true, "env-file": true, profile: true, ansi: true, progress: true },
      });
      if (!options) return this.unanalysed(args, frame);
      index = options.next;
    }
    if (args[index]?.value !== "exec") return this.cliText(args, 1, frame);
    const options = readOptions(args, index + 1, compose
      ? { flags: "dT", values: "euw", long: { detach: false, privileged: false, "no-TTY": false, env: true, user: true, workdir: true, index: true } }
      : { flags: "dit", values: "euw", long: { detach: false, interactive: false, tty: false, privileged: false, env: true, "env-file": true, user: true, workdir: true, "detach-keys": true } });
    if (!options || options.next + 1 >= args.length) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next + 1), frame);
    await this.argv(args.slice(options.next + 1), this.remoteFrame(frame), stdin);
  }

  // kubectl, oc, pct, lxc and incus exec (and kubectl run or debug) take the command after "--" as an argument vector.
  async separated(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const separator = args.findIndex((arg) => arg.value === "--");
    const runs = args.slice(1, separator).some((arg) => ["exec", "run", "debug"].includes(arg.value ?? ""));
    if (!runs) return this.cliText(args, 1, frame);
    if (separator < 0 || separator + 1 >= args.length) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, separator + 1), frame);
    await this.argv(args.slice(separator + 1), this.remoteFrame(frame), stdin);
  }

  // hc run and hc exec: one word is a shell line, several words an argument vector. hc send pastes a message for the
  // program in a terminal (an agent's prompt): nothing here runs it. hc keys presses keys in a terminal, which may be a
  // shell: it keeps the text rule. hc file read prints a file.
  async hc(args: Arg[], frame: Frame, stdin: Stdin): Promise<void> {
    const subcommand = args[1]?.value;
    if (subcommand === "send") return;
    if (subcommand === "keys") return this.unanalysed(args, frame);
    if (subcommand === "file") {
      this.recordAll(args.slice(0, 3), frame);
      if (args[2]?.value !== "read") return;
      const options = readOptions(args, 3, { flags: "", values: "", long: { on: true, json: false } });
      if (!options) return this.unanalysed(args, frame);
      return this.leaf("cat", [args[0], ...args.slice(options.next)], this.remoteFrame(frame), NO_STDIN);
    }
    if (subcommand !== "run" && subcommand !== "exec") {
      this.recordAll(args, frame);
      if (frame.remote) frame.remote.unconstrained = true;
      return;
    }
    const options = readOptions(args, 2, {
      flags: "hi",
      values: "",
      long: {
        json: false, name: true, cwd: true, on: true, label: true, parent: true, "no-parent": false, "no-notify": false,
        "outlive-parent": false, rm: false, keep: false, bg: false, timeout: true, env: true, stdin: false, help: false,
      },
    });
    if (!options) return this.unanalysed(args, frame);
    this.recordAll(args.slice(0, options.next), frame);
    const words = args.slice(options.next);
    const remote = this.remoteFrame(frame);
    if (words.length === 1) {
      if (words[0].value === undefined) return this.unanalysed(words, remote);
      return this.script(words[0].value, remote, stdin);
    }
    if (words.length > 1) await this.argv(words, remote, stdin);
  }

  async find(args: Arg[], frame: Frame): Promise<void> {
    const oneValue = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-type",
      "-xtype", "-maxdepth", "-mindepth", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-newer", "-size",
      "-user", "-group", "-perm", "-printf", "-uid", "-gid", "-links", "-inum", "-samefile"]);
    const noValue = new Set(["-print", "-print0", "-prune", "-o", "-or", "-a", "-and", "-not", "!", "(", ")", "-empty",
      "-readable", "-writable", "-executable", "-xdev", "-mount", "-follow", "-ls", "-delete", "-depth", "-daystart",
      "-quit", "-true", "-false", "-nouser", "-nogroup", "-H", "-L", "-P"]);
    let namesOnly = true;
    for (let index = 1; index < args.length; index++) {
      const word = args[index].value;
      if (word === undefined) {
        namesOnly = false;
        continue;
      }
      if (["-exec", "-execdir", "-ok", "-okdir"].includes(word)) {
        const end = args.findIndex((arg, position) => position > index && (arg.value === ";" || arg.value === "+"));
        if (end < 0 || end === index + 1) return this.unanalysed(args, frame);
        this.record(word, args[index].raw, frame);
        await this.argv(args.slice(index + 1, end), frame, NO_STDIN);
        index = end;
        continue;
      }
      this.record(args[index].text, args[index].raw, frame);
      if (oneValue.has(word)) {
        index++;
        if (args[index]) this.record(args[index].text, args[index].raw, frame);
      } else if (word.startsWith("-") && !noValue.has(word)) {
        namesOnly = false;
      }
    }
    if (frame.remote && !namesOnly) frame.remote.unconstrained = true;
  }

  // A command without a syntax rule for nested invocations.
  async leaf(program: string, args: Arg[], frame: Frame, stdin: Stdin, opaque = false): Promise<void> {
    this.recordAll(args, frame);
    // A heredoc or here-string belongs to the command that reads it, in that command's environment.
    const stdinText = stdin.kind === "text" ? stdin.text : "";
    if (stdinText) this.record(stdinText, stdinText, frame);
    const readable = !opaque && DATA.has(program);
    const argumentText = [...args.slice(1).map((arg) => arg.raw), stdinText].join(" ");
    if ((opaque || !LITERAL_TEXT.has(program)) && LEGACY_INFISICAL.test(argumentText)) this.findings.add("secret-command");
    if (!frame.remote) {
      if (!readable && REMOTE_WORD.test(argumentText)) this.findings.add("unanalysed");
      return;
    }
    if (program === "printenv" || (program === "set" && setPrints(args))) this.findings.add("remote-environment");
    else if (!readable) {
      const text = [...args.slice(1).map((arg) => arg.text), stdinText].join("\n");
      if ((opaque || INTERPRETER.test(program) ? SCRIPT_ENVIRONMENT : TOOL_ENVIRONMENT).test(text)) this.findings.add("remote-environment");
    }
    if (!namesOnly(program, args)) frame.remote.unconstrained = true;
  }
}

// set without arguments prints every variable; set -x and set -o xtrace make the shell trace commands with their
// expanded values.
function setPrints(args: Arg[]): boolean {
  if (args.length === 1) return true;
  for (let index = 1; index < args.length; index++) {
    const word = args[index].value;
    if (word === undefined || word === "--") return false;
    if (!/^[-+]/.test(word)) return false;
    if (word.startsWith("-") && word.slice(1).includes("x")) return true;
    if (/o/.test(word.slice(1)) && args[index + 1]?.value === "xtrace" && word.startsWith("-")) return true;
  }
  return false;
}

// A path that is a stream rather than a file (/dev/stdout, /dev/fd/1, /proc/self/fd/1...), as an operand or an
// option value: editing it in place prints it.
const STREAM_PATH = /(?:^|=)\/(?:dev|proc)\//;

// Whether a command's output is limited to file names, metadata, counts, a status, or nothing, from the commands and
// options listed here only. Every word must be known: an expansion can carry a value into an operand that an error
// message then prints.
function namesOnly(program: string, args: Arg[]): boolean {
  if (args.some((arg) => arg.value === undefined)) return false;
  if (SILENT.has(program) || program === "set" || program === "echo" || program === "printf") return true;
  // Not --files0-from, which reads file names from a file and prints them back.
  if (program === "wc") return !!scanOptions(args, { flags: "lcmwL", values: "", long: { lines: false, bytes: false, chars: false, words: false, "max-line-length": false } });
  if (program === "ls") {
    return !!scanOptions(args, { flags: "1aAdFhilLrRsStU", values: "", long: { all: false, "almost-all": false, directory: false, "human-readable": false, recursive: false } });
  }
  if (program === "stat") {
    return !!scanOptions(args, { flags: "fLt", values: "c", long: { format: true, printf: true, dereference: false, "file-system": false, terse: false } });
  }
  if (program === "grep" || program === "egrep" || program === "fgrep") return grepCounts(args);
  if (program === "rg") return rgCounts(args);
  if (program === "sed") return sedInPlace(args);
  return false;
}

function grepCounts(args: Arg[]): boolean {
  const options = scanOptions(args, {
    flags: "cLlqsiIvnHhwxEFGPrRaozZUTb",
    values: "emABCdD",
    long: {
      count: false, "files-with-matches": false, "files-without-match": false, quiet: false, silent: false,
      "ignore-case": false, "invert-match": false, "fixed-strings": false, "extended-regexp": false, recursive: false,
      "line-number": false, "with-filename": false, "no-filename": false, "word-regexp": false, "line-regexp": false,
      "no-messages": false, include: true, exclude: true, "exclude-dir": true, regexp: true, color: false, colour: false,
    },
  });
  return !!options && ["c", "l", "L", "q", "count", "files-with-matches", "files-without-match", "quiet", "silent"].some((name) => options.has(name));
}

function rgCounts(args: Arg[]): boolean {
  const options = scanOptions(args, {
    flags: "cqlLiSsFwxnNHuU.",
    values: "egtTmM",
    long: {
      count: false, "count-matches": false, "files-with-matches": false, "files-without-match": false, quiet: false,
      files: false, hidden: false, "no-ignore": false, "ignore-case": false, "smart-case": false, "fixed-strings": false,
      "word-regexp": false, glob: true, type: true, regexp: true, "max-depth": true, follow: false,
    },
  });
  return !!options && ["c", "q", "l", "count", "count-matches", "files-with-matches", "files-without-match", "quiet", "files"].some((name) => options.has(name));
}

// The options anywhere among the arguments (grep and rg accept them after operands), or undefined for an unknown one.
function scanOptions(args: Arg[], spec: OptionSpec): Set<string> | undefined {
  const seen = new Set<string>();
  let index = 1;
  while (index < args.length) {
    const word = args[index].value;
    if (word === "--") break;
    if (word === undefined || !word.startsWith("-") || word === "-") {
      if (word === undefined && args[index].text.startsWith("-")) return undefined;
      index++;
      continue;
    }
    const options = readOptions(args, index, spec);
    if (!options) return undefined;
    for (const name of options.seen) seen.add(name);
    index = Math.max(options.next, index + 1);
  }
  return seen;
}

// An in-place sed that only substitutes or deletes lines: its output goes back into the file.
const SED_SCRIPT = /^\s*(?:\d+|\$|\/(?:[^/\\]|\\.)*\/)?\s*(?:s(.)(?:(?!\1)[^\\]|\\.)*\1(?:(?!\1)[^\\]|\\.)*\1[gI0-9]*|d)\s*$/s;
function sedInPlace(args: Arg[]): boolean {
  let inPlace = false;
  const scripts: string[] = [];
  let index = 1;
  let operands = false;
  while (index < args.length) {
    const word = args[index].value;
    if (word === undefined) {
      if (!operands && scripts.length === 0) return false;
      index++;
      continue;
    }
    if (!operands && word === "--") {
      operands = true;
    } else if (!operands && /^-i/.test(word)) {
      inPlace = true;
      // BSD sed takes the backup suffix as a separate, possibly empty, word.
      if (word === "-i" && args[index + 1]?.value === "") index++;
    } else if (!operands && /^--in-place(?:=.*)?$/.test(word)) {
      inPlace = true;
    } else if (!operands && /^-[Ers]+$/.test(word)) {
      // extended regexps, separate files
    } else if (!operands && (word === "-e" || word === "--expression")) {
      const script = args[++index]?.value;
      if (script === undefined) return false;
      scripts.push(script);
    } else if (!operands && word.startsWith("--expression=")) {
      scripts.push(word.slice("--expression=".length));
    } else if (!operands && word.startsWith("-") && word !== "-") {
      return false;
    } else if (scripts.length === 0) {
      scripts.push(word);
    }
    index++;
  }
  if (args.some((arg) => STREAM_PATH.test(arg.value ?? ""))) return false;
  return inPlace && scripts.length > 0 && scripts.every((script) => script.split(/[;\n]/).every((part) => SED_SCRIPT.test(part)));
}

/** True when the command names a program that can run commands elsewhere. */
export function mentionsRemote(command: string): boolean {
  return REMOTE_WORD.test(command);
}

/** The text rule the shield applied before this analysis, for commands the analysis cannot read. */
export function legacyRemoteRule(command: string): boolean {
  return CREDENTIAL_OPERAND.test(command) || LEGACY_ENVIRONMENT.test(command) || LEGACY_DOTENV.test(command);
}

export async function analyseCommand(command: string): Promise<Analysis> {
  const analyzer = new Analyzer();
  await analyzer.script(command, {}, NO_STDIN);
  for (const root of analyzer.roots) if (root.sensitive && root.unconstrained) analyzer.findings.add("remote-file");
  return { findings: analyzer.findings, localText: analyzer.local.join("\n") };
}
