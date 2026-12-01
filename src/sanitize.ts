// R4 P1/P2: size-cap sanitize + secret masking for every stored hook event payload.
// Applied to ALL events (UserPromptSubmit/PostToolUse/Stop/PreCompact/SessionStart), not just
// PostToolUse. Masking is best-effort defense in depth, not a guarantee — see README ("Storage").

const STRING_CAP = 4000;
const COMMAND_CAP = 1000;
const TOOL_RESPONSE_CAP = 1000;
const ARRAY_CAP = 100;
const PAYLOAD_CAP = 64 * 1024;

const SECRET_KEY_SUFFIXES = [
  "apikey",
  "accesskey",
  "secretaccesskey",
  "secretkey",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "sessiontoken",
  "apitoken",
  "authtoken",
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "bearer",
  "authorization",
  "credential",
  "credentials",
  "privatekey",
  "clientsecret",
  "databaseurl",
  "redisurl",
  "connectionstring",
  "dsn",
  "pem",
  "cert",
  "auth",
  "secretkeybase"
];
const SECRET_NAME_PATTERN =
  "secret[_-]?access[_-]?key|secret[_-]?key[_-]?base|secret[_-]?key|access[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|api[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|database[_-]?url|redis[_-]?url|connection[_-]?string|authorization|credentials?|password|passphrase|passwd|bearer|secret|token|pwd|dsn|pem|cert|auth";
const KEY_VALUE_SECRET = new RegExp(
  `((?:${SECRET_NAME_PATTERN})["']?\\s*[:=]\\s*)(?:"([^"]+)"|'([^']+)'|([^\\s"',}]+))`,
  "gi"
);
const SPACE_SECRET = new RegExp(`((?:${SECRET_NAME_PATTERN})\\s+)(["']?)([A-Za-z0-9+/=._~-]{16,})\\2`, "gi");

// Suffix match (not exact) so vendor-prefixed env names match: OPENAI_API_KEY -> openaiapikey
// ends with apikey; AWS_SECRET_ACCESS_KEY -> ...secretaccesskey/accesskey. See review F2.
const SECRET_KEY = new RegExp(`(${SECRET_KEY_SUFFIXES.join("|")})$`);

export function sanitizeEventPayload(value: unknown): unknown {
  const sanitized = sanitizeValue(value, "");
  const json = JSON.stringify(sanitized);
  if (!json || json.length <= PAYLOAD_CAP) return sanitized;
  return { truncated: true, bytes: json.length, preview: json.slice(0, STRING_CAP) };
}

function sanitizeValue(value: unknown, key: string): unknown {
  if (typeof value === "string") {
    if (isSecretKey(key)) return "***";
    return capString(maskSecrets(value), key);
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, ARRAY_CAP).map((item) => sanitizeValue(item, key));
    if (value.length <= ARRAY_CAP) return items;
    return { truncated: true, count: value.length, items };
  }
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, nested]) => {
      if (normalizeKey(k) === "toolresponse") return [k, summarizeValue(nested)];
      return [k, sanitizeValue(nested, k)];
    })
  );
}

function capString(value: string, key: string): unknown {
  const normalized = normalizeKey(key);
  const limit = normalized === "command" || normalized === "cmd" ? COMMAND_CAP : STRING_CAP;
  if (value.length <= limit) return value;
  return { truncated: true, bytes: value.length, preview: value.slice(0, limit) };
}

function summarizeValue(value: unknown): Record<string, unknown> {
  const sanitized = typeof value === "string" ? value : sanitizeValue(value, "");
  const text = typeof sanitized === "string" ? sanitized : JSON.stringify(sanitized);
  const masked = maskSecrets(text ?? "");
  return {
    truncated: true,
    type: Array.isArray(value) ? "array" : typeof value,
    bytes: (text ?? "").length,
    preview: masked.slice(0, TOOL_RESPONSE_CAP)
  };
}

// Mask credential-shaped substrings inside free text (command strings, logs, tool output).
export function maskSecrets(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "***")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^\/\s@]+)@/gi, "$1***@")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "***")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, "***")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "***")
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, "***")
    .replace(/\bAIza[A-Za-z0-9_-]{35}\b/g, "***")
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "***")
    .replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "***")
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "bearer ***")
    .replace(KEY_VALUE_SECRET, (_, prefix, doubleQuoted, singleQuoted) => `${prefix}${doubleQuoted !== undefined ? '"***"' : singleQuoted !== undefined ? "'***'" : "***"}`)
    // "long hex/base64 after key-ish names" (space-separated form): require a 16+ char
    // credential-shaped token so ordinary prose after these words is not masked.
    .replace(SPACE_SECRET, "$1$2***$2");
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(normalizeKey(key));
}
