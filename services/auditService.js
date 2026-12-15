const REDACTED_KEYS = new Set([
  "token",
  "accesstoken",
  "authorization",
  "password",
  "secret",
  "code",
  "pairingcode",
  "confirmationcode",
  "paciente",
  "patient",
  "patient_id",
  "doctor",
  "doctor_id"
]);

function sanitizeMeta(value, depth = 0) {
  if (depth > 4) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > 200 ? value.slice(0, 200) + "..." : value;
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeMeta(item, depth + 1));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeMeta(v, depth + 1);
    }
  }
  return out;
}

function createAuditLogger({ sink } = {}) {
  const writeEntry = sink || ((entry) => {
    console.log(JSON.stringify(entry));
  });

  function log({
    requestId = null,
    channel = "unknown",
    identity = "anonymous",
    operation = "unknown",
    outcome = "unknown",
    statusCode = null,
    durationMs = null,
    meta = undefined
  }) {
    const entry = {
      type: "audit",
      timestampUtc: new Date().toISOString(),
      requestId,
      channel,
      identity: String(identity || "anonymous"),
      operation,
      outcome,
      statusCode,
      durationMs: typeof durationMs === "number" ? Math.max(0, Math.round(durationMs)) : null
    };

    if (meta && typeof meta === "object") {
      entry.meta = sanitizeMeta(meta);
    }

    try {
      writeEntry(entry);
    } catch {
      // Never crash request handling on audit sink error
    }

    return entry;
  }

  return { log };
}

const defaultAuditLogger = createAuditLogger();

module.exports = {
  createAuditLogger,
  defaultAuditLogger,
  sanitizeMeta
};
