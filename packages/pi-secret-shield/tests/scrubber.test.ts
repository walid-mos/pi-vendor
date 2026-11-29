import assert from "node:assert/strict";
import { readFile, unlink } from "node:fs/promises";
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
  assert.equal((await preflight("read", { path: file })).block, true);
  assert.equal((await preflight("bash", { command: `ssh example 'python3 - ${file}' <<'PY'\nprint('diagnostic')\nPY` })).block, true);
  assert.equal((await preflight("bash", { command: "ssh example python3 - <<'PY'\npath = '/example/.config/magpie/logins.json'\nPY" })).block, true);
  assert.equal((await preflight("bash", { command: "infisical sm secrets get -o json | jq 'keys'" })).block, true);
  assert.equal((await preflight("bash", { command: "printenv CLAUDE_CODE_OAUTH_TOKEN" }))?.block, true);
  assert.equal((await preflight("bash", { command: "infisical sm secrets get --help" }))?.block, undefined);
  assert.equal((await preflight("bash", { command: "ssh example magpie accounts claude" }))?.block, undefined);
});

test("filters failed tool results, including the diagnostics and structured output", async () => {
  const output = await hooks.get("tool_result")({
    content: [{ type: "text", text: diagnostic }],
    details: { stderr: diagnostic },
    structuredContent: { output: diagnostic },
    isError: true,
  }, ctx);
  checkNoSecrets(output);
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

test("the shield test command only displays the scrubbed sample", async () => {
  const notifications = [];
  await commands.get("shield").handler(`test ${refreshToken}`, { ui: { notify: (text) => notifications.push(text) } });
  checkNoSecrets(notifications);
  assert.match(notifications[0], /REDACTED/);
});
