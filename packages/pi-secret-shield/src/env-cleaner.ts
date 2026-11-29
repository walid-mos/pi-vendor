export const SENSITIVE_ENV_PATTERN =
  /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|APIKEY)(?:$|_)/i;

// Safe list of variables that might match the pattern but are actually safe to preserve
export const SAFE_ENV_VAR_EXEMPTIONS = new Set([
  "STARSHIP_SESSION_KEY",
  "SSH_AUTH_SOCK", // Keep socket for git SSH without exposing keys directly
]);

/**
 * Sanitizes an environment object by stripping out variables that look like secrets/tokens.
 */
export function sanitizeEnvironment(
  env: Record<string, string | undefined>
): { sanitizedEnv: Record<string, string | undefined>; strippedVars: string[] } {
  const sanitizedEnv: Record<string, string | undefined> = {};
  const strippedVars: string[] = [];

  for (const [key, value] of Object.entries(env)) {
    if (SAFE_ENV_VAR_EXEMPTIONS.has(key)) {
      sanitizedEnv[key] = value;
      continue;
    }

    if (SENSITIVE_ENV_PATTERN.test(key)) {
      strippedVars.push(key);
      continue;
    }

    sanitizedEnv[key] = value;
  }

  return { sanitizedEnv, strippedVars };
}
