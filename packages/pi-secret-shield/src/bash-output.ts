import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { commandEnvFiles, knownValues } from "./known-values.ts";
import { SECRET_PATTERNS } from "./patterns.ts";
import { scrubText, type ScrubResult } from "./scrubber.ts";

// Buffer in memory so tokens and multiline keys spanning chunks are scanned before Pi renders or spools the output.
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

export function protectBashOutput(operations: BashOperations, report: (result: ScrubResult) => void): BashOperations {
  return {
    async exec(command, cwd, options) {
      const chunks: Buffer[] = [];
      let bytes = 0;
      try {
        return await operations.exec(command, cwd, {
          ...options,
          onData(chunk) {
            bytes += chunk.length;
            if (bytes > MAX_CAPTURE_BYTES) {
              chunks.length = 0;
              return;
            }
            chunks.push(chunk);
          },
        });
      } finally {
        if (bytes > MAX_CAPTURE_BYTES) {
          options.onData(Buffer.from("[pi-secret-shield] Output withheld because it exceeded the 16 MiB scan limit. Request a narrower result.\n"));
        } else if (bytes > 0) {
          const known = knownValues(cwd, commandEnvFiles(command, cwd));
          const result = scrubText(Buffer.concat(chunks, bytes).toString("utf8"), SECRET_PATTERNS, known);
          report(result);
          options.onData(Buffer.from(result.value));
        }
      }
    },
  };
}
