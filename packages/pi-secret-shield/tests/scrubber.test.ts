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
  assert.equal((await preflight("bash", { command: "printenv CLAUDE_CODE_OAUTH_TOKEN" }))?.block, true);
  assert.equal((await preflight("bash", { command: "infisical sm secrets get --help" }))?.block, undefined);
  assert.equal((await preflight("bash", { command: "ssh example magpie accounts claude" }))?.block, undefined);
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

test("the shield test command only displays the scrubbed sample", async () => {
  const notifications = [];
  await commands.get("shield").handler(`test ${refreshToken}`, { ui: { notify: (text) => notifications.push(text) } });
  checkNoSecrets(notifications);
  assert.match(notifications[0], /REDACTED/);
});
