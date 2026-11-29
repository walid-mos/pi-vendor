import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  createReadToolDefinition,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { protectBashOutput } from "./bash-output.ts";
import { credentialPath, credentialReadOperations } from "./credential-read.ts";
import { SECRET_PATTERNS } from "./patterns.ts";
import { knownValues } from "./known-values.ts";
import { isDangerousBashCommand } from "./preflight.ts";
import { scrubText, scrubValue, type ScrubResult } from "./scrubber.ts";

function toolPath(path: string, cwd: string): string {
  return resolve(cwd, path.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir()));
}

export default function piSecretShield(pi: ExtensionAPI) {
  let redactedCount = 0;
  let blockedCount = 0;
  const matchedTypes = new Map<string, number>();
  function recordRedactions(result: ScrubResult<unknown>) {
    redactedCount += result.redactedCount;
    for (const type of result.matchedTypes) matchedTypes.set(type, (matchedTypes.get(type) ?? 0) + 1);
  }

  const read = createReadToolDefinition(process.cwd());
  pi.registerTool({
    ...read,
    defaultActive: false,
    description: `${read.description} Known credential JSON and dotenv files show only field names and types.`,
    async execute(id, params, signal, onUpdate, ctx) {
      const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
      const guardedRead = createReadToolDefinition(ctx.cwd, {
        autoResizeImages: settings.getImageAutoResize(),
        operations: credentialReadOperations,
      });
      return guardedRead.execute(id, params, signal, onUpdate, ctx);
    },
  });

  // Keep Pi's normal rendering, timeout, truncation and structured output. Replace the byte source before any of them see it.
  const bash = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...bash,
    defaultActive: false,
    async execute(id, params, signal, onUpdate, ctx) {
      const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
      const operations = protectBashOutput(createLocalBashOperations({ shellPath: settings.getShellPath() }), recordRedactions);
      const guardedBash = createBashToolDefinition(ctx.cwd, { operations, commandPrefix: settings.getShellCommandPrefix() });
      return guardedBash.execute(id, params, signal, onUpdate, ctx);
    },
  });

  pi.on("user_bash", (_event, ctx) => {
    const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
    return { operations: protectBashOutput(createLocalBashOperations({ shellPath: settings.getShellPath() }), recordRedactions) };
  });

  pi.on("tool_call", async (event, ctx) => {
    let reason: string | undefined;
    if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "grep") {
      const path = event.input.path;
      if (typeof path === "string" && await credentialPath(toolPath(path, ctx.cwd))) {
        reason = "Raw access to a credential file is blocked. Use read for the metadata view or use the application's status command.";
      }
    } else if (event.toolName === "bash") {
      const command = event.input.command;
      if (typeof command === "string" && isDangerousBashCommand(command, ctx.cwd)) {
        reason = "Command blocked because it can print secrets the shield cannot mask: a credential on another machine or outside its standard location, or a command that prints a secret. Local credential files at their standard locations stay readable with their values masked. Use pi auth check for provider status, or the Infisical skill for vault inventory and runtime injection.";
      }
    }
    if (!reason) return;
    blockedCount++;
    if (ctx.hasUI) ctx.ui.notify("[pi-secret-shield] " + reason, "warning");
    return { block: true, reason: "[pi-secret-shield] " + reason };
  });

  pi.on("tool_result", (event, ctx) => {
    const reports: ScrubResult<unknown>[] = [];
    const known = knownValues(ctx.cwd);
    const content = event.content.map((block) => {
      if (block.type !== "text") return block;
      const result = scrubText(block.text, SECRET_PATTERNS, known);
      reports.push(result);
      return { ...block, text: result.value };
    });
    const details = scrubValue(event.details, SECRET_PATTERNS, undefined, known);
    const structured = scrubValue(event.structuredContent, SECRET_PATTERNS, undefined, known);
    reports.push(details, structured);

    const count = reports.reduce((total, report) => total + report.redactedCount, 0);
    if (count === 0) return;
    for (const report of reports) recordRedactions(report);
    if (ctx.hasUI) ctx.ui.notify(`[pi-secret-shield] Redacted ${count} match(es) from tool output.`, "warning");
    return {
      content,
      ...(details.redactedCount ? { details: details.value } : {}),
      ...(structured.value !== undefined ? { structuredContent: structured.value } : {}),
    };
  });

  pi.registerCommand("shield", {
    description: "Manage and inspect SecretShield protection",
    handler: async (args, ctx) => {
      const sub = (args || "").trim().toLowerCase();
      if (sub === "status" || sub === "") {
        const types = Array.from(matchedTypes, ([type, count]) => `  • ${type}: ${count}`).join("\n");
        ctx.ui.notify([
          "SecretShield status",
          `  Matches redacted: ${redactedCount}`,
          `  Unsafe operations blocked: ${blockedCount}`,
          `  Guarded patterns: ${SECRET_PATTERNS.length}`,
          types,
        ].filter(Boolean).join("\n"), "info");
      } else if (sub === "list") {
        const types = SECRET_PATTERNS.map((pattern, index) => `${index + 1}. ${pattern.name}`);
        ctx.ui.notify(`SecretShield active patterns\n${types.join("\n")}`, "info");
      } else if (sub.startsWith("test ")) {
        const result = scrubText(args.slice(5));
        // Only report the detector verdict. An unrecognized sample may still be a secret.
        const verdict = result.redactedCount ? `REDACTED ${result.redactedCount} match(es)` : "No matching pattern";
        ctx.ui.notify(verdict, result.redactedCount ? "warning" : "info");
      } else {
        ctx.ui.notify("Usage: /shield [status | list | test <synthetic sample>]", "info");
      }
    },
  });
}
