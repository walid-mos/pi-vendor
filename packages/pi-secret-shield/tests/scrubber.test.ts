import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import shield from "../src/index.ts";

const hooks = new Map();
const tools = new Map();
const commands = new Map();
shield({
  on: (name, handler) => hooks.set(name, handler),
  registerTool: (tool) => tools.set(tool.name, tool),
  registerCommand: (name, command) => commands.set(name, command),
} as Parameters<typeof shield>[0]);
const ctx = {
  hasUI: false,
  cwd: process.cwd(),
  isProjectTrusted: () => false,
  sessionManager: { getSessionId: () => "synthetic", getSessionFile: () => undefined },
};
const refreshToken = ["rt", "1", "e4G7vm2Yw9".repeat(8)].join(".");
const setupToken = ["sk", "ant", "oat01", "Q8gL2bY6kn".repeat(8)].join("-");
const diagnostic = `logins.json [{'auth': {'setupToken': '${setupToken}', 'refresh_token': '${refreshToken}'}}]`;

function preflight(toolName, input) {
  return hooks.get("tool_call")({ toolName, input }, ctx);
}

function checkNoSecrets(value) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(refreshToken), "Codex refresh token is still visible");
  assert.ok(!text.includes(setupToken), "Claude setup token is still visible");
}

test("blocks the credential-file diagnostic before SSH or Python runs", async () => {
  const file = "/example/.config/magpie/logins.json";
  assert.equal((await preflight("read", { path: file }))?.block, undefined);
  assert.equal((await preflight("edit", { path: file })).block, true);
  assert.equal((await preflight("bash", { command: `ssh example 'python3 - ${file}' <<'PY'\nprint('diagnostic')\nPY` })).block, true);
  assert.equal((await preflight("bash", { command: "ssh example python3 - <<'PY'\npath = '/example/.config/magpie/logins.json'\nPY" })).block, true);
  assert.equal((await preflight("bash", { command: "infisical sm secrets get -o json | jq 'keys'" })).block, true);
  assert.equal((await preflight("bash", { command: "infisical sm secrets get --help" }))?.block, undefined);
  assert.equal((await preflight("bash", { command: "ssh example magpie accounts claude" }))?.block, undefined);
});

test("allows searching documentation for a secret command as literal text", async () => {
  const command = "grep -F 'infisical secrets get' docs.md";
  assert.equal((await preflight("bash", { command }))?.block, undefined);
});

test("reads credential attributes without emitting even opaque values", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "shield-metadata-"));
  try {
    const directory = join(cwd, ".pi", "agent");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "auth.json");
    const opaque = "opaque value with no token prefix";
    await writeFile(path, JSON.stringify({ provider: { type: "api_key", key: opaque, refresh: refreshToken } }));
    await symlink(path, join(cwd, "alias.json"));
    await writeFile(join(cwd, ".env"), `PROVIDER_KEY='${opaque}'\n`);
    await writeFile(join(cwd, "ordinary.json"), '{"key":"public data"}');
    const read = tools.get("read");
    assert.ok(read, "read must project protected credential contents");
    const execute = (path, range = {}) => read.execute("metadata", { path, ...range }, undefined, undefined, { ...ctx, cwd });
    for (const file of ["@.pi/agent/auth.json", "alias.json"]) {
      const result = await execute(file);
      assert.match(result.structuredContent, /"provider"/);
      assert.match(result.structuredContent, /"key": "\[string\]"/);
      assert.doesNotMatch(JSON.stringify(result), /opaque value|api_key/);
      checkNoSecrets(result);
    }
    const partial = await execute("alias.json", { offset: 3, limit: 1 });
    assert.match(partial.structuredContent, /"type": "\[string\]"/);
    const dotenv = await execute(".env");
    assert.match(dotenv.structuredContent, /PROVIDER_KEY/);
    assert.doesNotMatch(JSON.stringify(dotenv), /opaque value/);
    assert.equal((await execute("ordinary.json")).structuredContent, '{"key":"public data"}');
    await writeFile(path, `broken JSON with ${opaque}`);
    await assert.rejects(execute("alias.json"), { message: "Credential metadata unavailable: invalid JSON." });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("allows provider status while blocking the flag that emits the credential", async () => {
  assert.equal((await preflight("bash", { command: "pi auth check --provider openai-codex --no-refresh --json" }))?.block, undefined);
  assert.equal((await preflight("bash", { command: "pi auth check --provider openai-codex '--credentials'" }))?.block, true);
  assert.equal((await preflight("bash", { command: "bash ~/.pi/agent/skills/infisical/scripts/list-secret-names.sh magpie main /providers" }))?.block, undefined);
  assert.equal((await preflight("bash", { command: "infisical sm run --env main -- ./app" }))?.block, undefined);
});

test("filters failed tool results, including the diagnostics and structured output", async () => {
  const event = {
    content: [{ type: "text", text: diagnostic }],
    details: { stderr: diagnostic },
    structuredContent: { output: diagnostic },
    isError: true,
  };
  const output = await hooks.get("tool_result")(event, ctx);
  // Pi keeps every field the hook leaves out of its patch, so check what Pi will store.
  checkNoSecrets({ ...event, ...output });
  assert.match(output.content[0].text, /REDACTED/);
});

test("scrubs failed Bash output before Pi emits a partial or writes the full output file", async () => {
  const bash = tools.get("bash");
  assert.ok(bash, "Bash must use the filtering operations");
  // The command itself only contains fragments, so it does not hand Bash a complete credential as an argument.
  const pieces = refreshToken.match(/.{1,8}/g) ?? [];
  const command = `printf 'safe marker\\n' >&2; printf '%s' ${pieces.map((piece) => `'${piece}'`).join(" ")} >&2; printf '\\n' >&2; awk 'BEGIN { for (i = 0; i < 75000; i++) print "ordinary output" }'; exit 7`;
  const updates = [];
  const result = await bash.execute("synthetic", { command }, undefined, (update) => updates.push(update), ctx);
  assert.equal(result.structuredContent.exit_code, 7);
  assert.equal(result.structuredContent.truncated, true);
  const outputPath = result.structuredContent.full_output_path;
  assert.ok(outputPath);
  assert.ok(updates.some((update) => JSON.stringify(update).includes("ordinary output")));
  checkNoSecrets(updates);
  checkNoSecrets(result);
  try {
    const fullOutput = await readFile(outputPath, "utf8");
    checkNoSecrets(fullOutput);
    assert.match(fullOutput, /safe marker\n\[REDACTED_CODEX_REFRESH_TOKEN\]/);
  } finally {
    await unlink(outputPath);
  }
});

test("masks an opaque environment credential printed without its name", async (t) => {
  const value = "opaque credential value without a recognized prefix";
  const original = process.env.SHIELD_FIXTURE_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.SHIELD_FIXTURE_API_KEY;
    else process.env.SHIELD_FIXTURE_API_KEY = original;
  });
  process.env.SHIELD_FIXTURE_API_KEY = value;
  const bash = tools.get("bash");
  const result = await bash.execute("opaque", { command: "printf '%s' \"${SHIELD_FIXTURE_API_KEY}\"" }, undefined, undefined, ctx);
  assert.equal(result.structuredContent.output, "[REDACTED_ENVIRONMENT_VALUE]");
  assert.doesNotMatch(JSON.stringify(result), /opaque credential value/);
});

// A fake home whose credential files hold opaque values that no token pattern recognizes.
async function fakeHome(t) {
  const home = await mkdtemp(join(tmpdir(), "shield-home-"));
  const saved = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, NEUTRAL: process.env.SHIELD_FIXTURE_CONN };
  t.after(async () => {
    for (const [name, value] of [["HOME", saved.HOME], ["PI_CODING_AGENT_DIR", saved.PI_CODING_AGENT_DIR], ["SHIELD_FIXTURE_CONN", saved.NEUTRAL]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  delete process.env.PI_CODING_AGENT_DIR;
  const values = {
    access: "qvzkpwhjxnrtmbfgdslcyouaeiqvzkpw",
    apiKey: "opaque api key value without prefix",
    keyName: "hjxnrtmbfgdslcyouaeiqvzkpwqvzkpw",
    dotenv: "mbfgdslcyouaeiqvzkpwhjxnrt",
    sshLine: "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
    neutralEnv: "youaeiqvzkpwhjxnrtmbfgdslc",
  };
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await writeFile(join(home, ".pi", "agent", "auth.json"), JSON.stringify({
    "openai-codex": { type: "oauth", access: values.access },
    anthropic: { type: "api_key", key: values.apiKey },
    accounts: { [values.keyName]: { plan: "pro" } },
  }));
  await mkdir(join(home, ".ssh"));
  await writeFile(join(home, ".ssh", "deploy-prod"), `-----BEGIN OPENSSH PRIVATE KEY-----\n${values.sshLine}\n-----END OPENSSH PRIVATE KEY-----\n`);
  const project = join(home, "project");
  await mkdir(project);
  await writeFile(join(project, ".env.local"), `SESSION=${values.dotenv}\n`);
  process.env.SHIELD_FIXTURE_CONN = values.neutralEnv;
  return { home, project, values };
}

function checkNoValues(output, values) {
  const text = JSON.stringify(output);
  for (const [name, value] of Object.entries(values)) assert.ok(!text.includes(value), `${name} is still visible`);
}

async function runBash(command, cwd) {
  const result = await tools.get("bash").execute("bypass", { command }, undefined, undefined, { ...ctx, cwd });
  return result.content.map((block) => block.text).join("\n");
}

test("masks local credential values whatever command prints them", async (t) => {
  const { project, values } = await fakeHome(t);
  const commands = [
    "cd ~/.pi/agent && cat auth.json",
    "cat ~/.pi/agent/'auth'.json",
    "f=$HOME/.pi/agent/au; cat \"${f}th.json\"",
    "cp ~/.pi/agent/auth.json copy.json && cat copy.json",
    "sed -n 2p ~/.ssh/deploy-prod",
    "sed -n p .env.local",
    "set -a; . ./.env.local; printf '%s' \"$SESSION\"",
    "/usr/bin/env",
  ];
  for (const command of commands) {
    assert.equal((await preflight("bash", { command }))?.block, undefined, command);
    checkNoValues(await runBash(command, project), values);
  }
  const event = { toolName: "grep", content: [{ type: "text", text: `auth.json:1:${JSON.stringify(values)}` }], details: undefined, isError: false };
  checkNoValues({ ...event, ...await hooks.get("tool_result")(event, { ...ctx, cwd: project }) }, values);
});

test("lets attribute queries on credential files run", async (t) => {
  const { project, values } = await fakeHome(t);
  const expectations = [
    ["stat -f '%z bytes' ~/.pi/agent/auth.json", /bytes/],
    ["test -f ~/.pi/agent/auth.json && echo present", /present/],
    ["jq -c 'keys' ~/.pi/agent/auth.json", /"anthropic","openai-codex"/],
    ["env | cut -d= -f1 | grep SHIELD_FIXTURE", /SHIELD_FIXTURE_CONN/],
    ["test -f ~/.ssh/id_ed25519 || echo absent", /absent/],
  ];
  for (const [command, attribute] of expectations) {
    assert.equal((await preflight("bash", { command }))?.block, undefined, command);
    const output = await runBash(command, project);
    assert.match(output, attribute);
    checkNoValues(output, values);
  }
  assert.equal((await preflight("bash", { command: "ssh example cat ~/.pi/agent/auth.json" }))?.block, true);
  assert.equal((await preflight("bash", { command: "cat /elsewhere/.codex/auth.json" }))?.block, true);
  // Another machine's environment holds values the shield cannot know.
  for (const command of ["ssh example env", "ssh example printenv", "ssh example 'export -p'"]) {
    assert.equal((await preflight("bash", { command }))?.block, true, command);
  }
});

// Command shapes the text rule refused in real sessions, with generic hosts, keys and files. None of them can print
// another machine's environment or the contents of a sensitive file.
test("runs remote commands whose syntax cannot print a secret", async () => {
  const commands = [
    "hc run --on vps 'set -euo pipefail; make test'",
    "ssh example 'set -o pipefail; systemctl status app'",
    "ssh example 'env APP_MODE=dev ./server'",
    "docker exec app env NODE_ENV=test node --version",
    "kubectl exec pod -- sh -c 'set -e; ls /srv'",
    "ssh example bash -s <<'EOF'\nset -eu\nenv LANG=C sort list.txt\nEOF",
    "hc send t2 \"check whether set -e and env FOO=1 are needed\"",
    "grep -n 'pct set\\|pct exec' deploy.sh",
    "printf '%s\\n' 'ssh example env' > notes.md",
    "ssh example 'find /opt -name \".env\"'",
    "ssh example 'grep -c \"^API_KEY=\" .env.app'",
    "ssh example \"sed -i 's|^API_KEY=.*|API_KEY=replacement|' .env.app\"",
    "ssh example 'ls -la /srv/app/.env.app && test -f /srv/.codex/auth.json'",
  ];
  for (const command of commands) assert.equal((await preflight("bash", { command }))?.block, undefined, command);
});

test("allows pct set to change a container's numeric memory limit over SSH", async () => {
  const command = "ssh example 'pct set 100 --memory 512'";
  assert.equal((await preflight("bash", { command }))?.block, undefined, command);
});

test("still refuses remote commands that can print a secret", async () => {
  const commands = [
    "ssh example 'grep -n \"^API_KEY\" .env.app'",
    "ssh example 'grep \"^API_KEY\" .env.app | sed \"s/=.*/=x/\"'",
    "ssh example 'cd /srv && cat .env.app'",
    "ssh example 'find /srv -name .env -exec cat {} +'",
    "ssh example 'sed -i \"s/a/b/w /dev/stdout\" .env.app'",
    "ssh example 'grep -c API_KEY .env.app; systemctl restart app'",
    "ssh example 'set -x; deploy'",
    "docker exec app printenv API_KEY",
    "ssh example 'set'",
    "ssh example 'pct exec 100 -- printenv'",
    "ssh example 'pct set 100 --memory 512; printenv'",
    "docker exec app sh -c 'env | sort'",
    "hc run --on vps printenv",
    "sudo -u app ssh example 'export -p'",
    "bash -c \"ssh example printenv\"",
    "ssh example \"python3 -c 'import os; print(os.environ)'\"",
    "ssh example \"cd $APP_DIR && env\"",
    "echo env | ssh example",
    "ssh example 'env' (",
    "infisical secrets get API_KEY",
  ];
  for (const command of commands) assert.equal((await preflight("bash", { command }))?.block, true, command);
  const { reason } = await preflight("bash", { command: "ssh example 'grep -n \"^API_KEY\" .env.app'" });
  assert.doesNotMatch(reason, /API_KEY|example/, "the reason must not echo the command");
});

// Shapes the text rule refused that the first syntax analysis let through: a command supplied by ssh configuration,
// options of an action it does not model, substitutions in an unquoted heredoc, keys typed into a terminal, and
// operands that wrappers, expansions or stream paths fill.
test("keeps refusing what the analysis does not model", async () => {
  const commands = [
    "ssh -o RemoteCommand=printenv example",
    "ssh -o ProxyCommand=\"sh -c 'env >&2'\" example uptime",
    "docker compose --env-file .env config",
    "ssh example 'cat <<EOF\n$(printenv)\nEOF'",
    "cat <<EOF\n$(ssh example printenv)\nEOF",
    "hc keys t2 printenv Enter",
    "ssh example 'xargs -a .env.app echo'",
    "ssh example 'cp .env.app /dev/stdout'",
    "ssh example 'wc -l --files0-from=.env.app'",
    "ssh example 'ls \"$API_KEY\" .env.app'",
  ];
  for (const command of commands) assert.equal((await preflight("bash", { command }))?.block, true, command);
});

test("hides an opaque credential used as a key in the metadata view", async (t) => {
  const { home, project, values } = await fakeHome(t);
  const result = await tools.get("read").execute("metadata", { path: join(home, ".pi", "agent", "auth.json") }, undefined, undefined, { ...ctx, cwd: project });
  assert.match(result.structuredContent, /"openai-codex"/);
  assert.match(result.structuredContent, /"accounts"/);
  checkNoValues(result, values);
});

test("masks a token that terminal escape codes split", async () => {
  const ansi = /\x1b\[[0-9;]*m/g;
  const [head, tail] = [setupToken.slice(0, 24), setupToken.slice(24)];
  const command = `printf '%s\\033[0m%s' '${head}' '${tail}'`;
  assert.ok(!(await runBash(command, process.cwd())).replace(ansi, "").includes(setupToken), "model Bash");
  const { operations } = await hooks.get("user_bash")({ command, cwd: ctx.cwd }, ctx);
  const chunks = [];
  await operations.exec(command, process.cwd(), { onData: (chunk) => chunks.push(chunk) });
  assert.ok(!Buffer.concat(chunks).toString("utf8").replace(ansi, "").includes(setupToken), "user ! Bash");
});

test("keeps code that names a secret without containing one", async () => {
  const source = 'const config = { setupToken: "${process.env.SETUP}", password: process.env.DB_PASSWORD_VALUE };';
  const event = { toolName: "read", content: [{ type: "text", text: source }], details: undefined, isError: false };
  assert.equal((await hooks.get("tool_result")(event, ctx))?.content?.[0]?.text ?? source, source);
  const literal = { ...event, content: [{ type: "text", text: 'password: "hunter2hunter2hunter2"' }] };
  assert.doesNotMatch((await hooks.get("tool_result")(literal, ctx)).content[0].text, /hunter2/);
});

test("the shield test command only displays the scrubbed sample", async () => {
  const notifications = [];
  await commands.get("shield").handler(`test ${refreshToken}`, { ui: { notify: (text) => notifications.push(text) } });
  checkNoSecrets(notifications);
  assert.match(notifications[0], /REDACTED/);
});
