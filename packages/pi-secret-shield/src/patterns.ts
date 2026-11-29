export interface SecretPattern {
  name: string;
  regex: RegExp;
  replacement: string | ((match: string, ...groups: any[]) => string);
}

export const SECRET_PATTERNS: SecretPattern[] = [
  // 1. Private Keys
  {
    name: "Private Key Block",
    regex: /-----BEGIN (?:[A-Z0-9_-]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9_-]+ )?PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },

  // 2. Provider API Keys
  {
    name: "Anthropic API Key",
    regex: /\bsk-ant-(?:api|admin|oat)\d{2}-[a-zA-Z0-9_-]{20,}/g,
    replacement: "[REDACTED_ANTHROPIC_KEY]",
  },
  {
    name: "OpenAI API Key",
    regex: /\bsk-(?:proj-|svcacct-)?[a-zA-Z0-9_-]{32,}\b/g,
    replacement: "[REDACTED_OPENAI_KEY]",
  },
  {
    name: "Google / Gemini API Key",
    regex: /\bAIza[0-9A-Za-z-_]{35}\b/g,
    replacement: "[REDACTED_GOOGLE_API_KEY]",
  },
  {
    name: "GitHub Token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{36,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    name: "GitHub Fine-Grained Personal Access Token",
    regex: /\bgithub_pat_[a-zA-Z0-9_]{82}\b/g,
    replacement: "[REDACTED_GITHUB_PAT]",
  },
  {
    name: "GitLab Personal Access Token",
    regex: /\bglpat-[a-zA-Z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_GITLAB_TOKEN]",
  },
  {
    name: "AWS Access Key ID",
    regex: /\b(?:AKIA|ABIA|ACCA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_ACCESS_KEY]",
  },
  {
    name: "Slack Token",
    regex: /\bxox[baprs]-[0-9a-zA-Z]{10,48}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    name: "Stripe Key",
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9a-zA-Z]{24,}\b/g,
    replacement: "[REDACTED_STRIPE_KEY]",
  },
  {
    name: "Hugging Face Token",
    regex: /\bhf_[a-zA-Z0-9]{34,}\b/g,
    replacement: "[REDACTED_HUGGINGFACE_TOKEN]",
  },
  {
    name: "Doppler Token",
    regex: /\bdp\.(?:st|pt|sa)(?:\.[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_DOPPLER_TOKEN]",
  },
  {
    name: "NPM Token",
    regex: /\bnpm_[a-zA-Z0-9]{36}\b/g,
    replacement: "[REDACTED_NPM_TOKEN]",
  },
  {
    name: "PyPI Token",
    regex: /\bpypi-[A-Za-z0-9_-]{50,}\b/g,
    replacement: "[REDACTED_PYPI_TOKEN]",
  },

  // 3. Authorization Header / Bearer Token
  {
    name: "Bearer Token",
    regex: /(Bearer\s+)[a-zA-Z0-9_\-\.]{24,}/gi,
    replacement: (_match, p1) => `${p1}[REDACTED_BEARER_TOKEN]`,
  },

  // 4. JWT (JSON Web Token)
  {
    name: "JSON Web Token (JWT)",
    regex: /\beyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },

  {
    name: "Codex Refresh Token",
    regex: /\brt\.1\.[a-zA-Z0-9_-]{20,}/g,
    replacement: "[REDACTED_CODEX_REFRESH_TOKEN]",
  },

  // 5. Database Connection URLs with Passwords (postgres, mysql, mongodb, redis, amqp)
  {
    name: "Connection String Password",
    regex: /((?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/[^:\s\/]+:)([^@\s\/]+)(@)/gi,
    replacement: (_match, p1, _pass, p3) => `${p1}[REDACTED_PASSWORD]${p3}`,
  },

  // 6. Common Key-Value / Env-Var assignment in logs (e.g. SECRET_KEY=xyz, API_TOKEN: "xyz")
  {
    name: "Key-Value Secret Assignment",
    regex: /(\b(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|ID[_-]?TOKEN|SETUP[_-]?TOKEN|SECRET[_-]?VALUE|SECRET[_-]?KEY|AUTH[_-]?TOKEN|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|PASSWORD|PASSWD)\b["']?\s*[:=]\s*["']?)([^"'\s]{12,})(["']?)/gi,
    replacement: (match, prefix, secret, suffix) => {
      // Do not redact if secret looks like a placeholder
      if (/^(?:\[REDACTED_\w+\]|your[_-]|xxx|placeholder|<.*>|todo|dummy)/i.test(secret)) {
        return match;
      }
      // Source code that names where a secret comes from (an interpolation, an environment lookup,
      // a member expression) holds no value. Masking it would corrupt the file the agent reads and edits.
      if (/^(?:\$\{?[A-Za-z_]|\{\{|(?:process|import\.meta|Deno)\.env\b|os\.(?:environ|getenv)\b|getenv\(|env\(|ENV\[)/.test(secret) ||
        /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+[,;)}\]]*$/.test(secret)) {
        return match;
      }
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    },
  },
];
