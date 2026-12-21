const LEVEL_ORDER = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REDACT_KEY_RE = /token|authorization|secret|password|url|code|cookie/i;

function sanitizeValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[REDACTED_CIRCULAR]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = REDACT_KEY_RE.test(key) ? "[REDACTED]" : sanitizeValue(val, seen);
  }
  return out;
}

export function log(level, msg, fields = {}) {
  const minLevel = process.env.LOG_LEVEL ?? "info";
  const threshold = LEVEL_ORDER[minLevel] ?? LEVEL_ORDER.info;
  const rank = LEVEL_ORDER[level] ?? LEVEL_ORDER.info;
  if (rank < threshold) return;

  const entry = {
    level,
    msg,
    ts: new Date().toISOString(),
    ...sanitizeValue(fields),
  };
  console.log(JSON.stringify(entry));
}
