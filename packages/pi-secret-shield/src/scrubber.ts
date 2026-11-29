import { knownValues as loadKnownValues, type KnownValue } from "./known-values.ts";
import { SECRET_PATTERNS, type SecretPattern } from "./patterns.ts";

const SECRET_FIELD = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|setup[_-]?token|secret[_-]?value|secret[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret|password|passwd)$/i;

// Terminal escape codes (CSI and OSC) that could split a secret so the scan misses it.
const ANSI = /\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)|[\x1b\x9b][[\]()#;?]*(?:[<=>])?(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;

export interface ScrubResult<T = string> {
  value: T;
  redactedCount: number;
  matchedTypes: string[];
}

/**
 * Scrubs known secret patterns from a string.
 */
export function scrubText(
  text: string,
  patterns: SecretPattern[] = SECRET_PATTERNS,
  knownValues: KnownValue[] = loadKnownValues(),
): ScrubResult<string> {
  if (!text || typeof text !== "string") {
    return { value: text, redactedCount: 0, matchedTypes: [] };
  }

  // Scan the text as a terminal shows it. When nothing matches, keep the original with its colours.
  let result = text.includes("\x1b") || text.includes("\x9b") ? text.replace(ANSI, "") : text;
  let count = 0;
  const matched = new Set<string>();

  for (const { value, replacement } of knownValues) {
    const parts = result.split(value);
    if (parts.length === 1) continue;
    result = parts.join(replacement);
    count += parts.length - 1;
    matched.add("Known Local Value");
  }

  for (const pattern of patterns) {
    pattern.regex.lastIndex = 0; // Reset regex index for global searches
    if (pattern.regex.test(result)) {
      pattern.regex.lastIndex = 0;
      let patternMatches = 0;

      result = result.replace(pattern.regex, (...args) => {
        patternMatches++;
        matched.add(pattern.name);
        if (typeof pattern.replacement === "function") {
          return pattern.replacement(...args);
        }
        return pattern.replacement;
      });

      count += patternMatches;
    }
  }

  if (count === 0) return { value: text, redactedCount: 0, matchedTypes: [] };
  return {
    value: result,
    redactedCount: count,
    matchedTypes: Array.from(matched),
  };
}

/**
 * Recursively scrubs known secrets from objects, arrays, or primitive values.
 */
export function scrubValue<T = unknown>(
  input: T,
  patterns: SecretPattern[] = SECRET_PATTERNS,
  seen = new WeakSet<object>(),
  knownValues: KnownValue[] = loadKnownValues(),
): ScrubResult<T> {
  if (input === null || input === undefined) {
    return { value: input, redactedCount: 0, matchedTypes: [] };
  }

  if (typeof input === "string") {
    const res = scrubText(input, patterns, knownValues);
    return { value: res.value as unknown as T, redactedCount: res.redactedCount, matchedTypes: res.matchedTypes };
  }

  if (typeof input !== "object") {
    return { value: input, redactedCount: 0, matchedTypes: [] };
  }

  if (seen.has(input)) {
    return { value: "[REDACTED_CIRCULAR_REFERENCE]" as T, redactedCount: 1, matchedTypes: ["Circular Reference"] };
  }
  seen.add(input);

  let totalCount = 0;
  const allMatched = new Set<string>();

  if (Array.isArray(input)) {
    const newArr = input.map((item) => {
      const res = scrubValue(item, patterns, seen, knownValues);
      totalCount += res.redactedCount;
      res.matchedTypes.forEach((m) => allMatched.add(m));
      return res.value;
    });
    seen.delete(input);
    return {
      value: newArr as unknown as T,
      redactedCount: totalCount,
      matchedTypes: Array.from(allMatched),
    };
  }

  const entries = Object.entries(input).map(([key, val]) => {
    const safeKey = scrubText(key, patterns, knownValues);
    const res = typeof val === "string" && val.length > 0 && SECRET_FIELD.test(key)
      ? { value: "[REDACTED_SECRET]", redactedCount: 1, matchedTypes: ["Structured Secret Field"] }
      : scrubValue(val, patterns, seen, knownValues);
    totalCount += safeKey.redactedCount + res.redactedCount;
    for (const type of [...safeKey.matchedTypes, ...res.matchedTypes]) allMatched.add(type);
    return [safeKey.value, res.value];
  });
  seen.delete(input);

  return {
    value: Object.fromEntries(entries) as T,
    redactedCount: totalCount,
    matchedTypes: Array.from(allMatched),
  };
}
