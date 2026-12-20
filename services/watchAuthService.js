const crypto = require("node:crypto");
const { AppError } = require("./errors");

const READ_SCOPES = [
  "server:read",
  "pm2:read",
  "logs:read",
  "ec2:read",
  "odoo:db:read"
];

const WRITE_SCOPES = [
  "deploy:write",
  "ec2:restart",
  "odoo:restart",
  "cita:write",
  "odoo:db:write",
  "operations:confirm",
  "operations:read"
];

const ALL_SCOPES = new Set([...READ_SCOPES, ...WRITE_SCOPES]);
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function timingSafeHexEqual(hexA, hexB) {
  if (typeof hexA !== "string" || typeof hexB !== "string") return false;
  if (hexA.length !== hexB.length) return false;
  const bufA = Buffer.from(hexA, "utf8");
  const bufB = Buffer.from(hexB, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generatePairingCode(length = 8) {
  let code = "";
  for (let i = 0; i < length; i++) {
    code += PAIRING_ALPHABET[crypto.randomInt(0, PAIRING_ALPHABET.length)];
  }
  return code;
}

function createWatchAuthService({
  staticReadToken = process.env.WATCH_API_READ_TOKEN,
  staticWriteToken = process.env.WATCH_API_WRITE_TOKEN,
  tokensJson = process.env.WATCH_API_TOKENS_JSON,
  defaultTokenTtlSeconds = Number(process.env.WATCH_API_TOKEN_TTL_SECONDS || 86400),
  pairingTtlSeconds = 120,
  maxPairingAttempts = 3,
  nowFn = () => Date.now()
} = {}) {
  const sessions = new Map();
  const pairingCodes = new Map();

  const normalizedTtl =
    Number.isFinite(defaultTokenTtlSeconds) && defaultTokenTtlSeconds >= 60
      ? Math.min(defaultTokenTtlSeconds, 30 * 24 * 3600)
      : 86400;

  // 1. Token estático inicial (opcional): estrictamente limitado a lectura y >= 32 chars.
  if (staticReadToken && String(staticReadToken).trim().length >= 32) {
    const cleanToken = String(staticReadToken).trim();
    sessions.set("static-read", {
      id: "static-read",
      deviceName: "static-read-token",
      tokenHash: sha256Hex(cleanToken),
      scopes: new Set(READ_SCOPES),
      issuedAt: new Date(nowFn()).toISOString(),
      expiresAt: null,
      revoked: false,
      type: "static_readonly"
    });
  } else if (staticReadToken && String(staticReadToken).trim().length > 0) {
    console.warn(
      "[WatchAuth] WATCH_API_READ_TOKEN ignorado: debe tener al menos 32 caracteres de alta entropía."
    );
  }

  // 1b. Token estático de escritura dedicado (opcional): lectura + escritura, >= 32 chars.
  if (staticWriteToken && String(staticWriteToken).trim().length >= 32) {
    const cleanWriteToken = String(staticWriteToken).trim();
    sessions.set("static-write", {
      id: "static-write",
      deviceName: "static-write-token",
      tokenHash: sha256Hex(cleanWriteToken),
      scopes: new Set([...READ_SCOPES, ...WRITE_SCOPES]),
      issuedAt: new Date(nowFn()).toISOString(),
      expiresAt: null,
      revoked: false,
      type: "static_write"
    });
  } else if (staticWriteToken && String(staticWriteToken).trim().length > 0) {
    console.warn(
      "[WatchAuth] WATCH_API_WRITE_TOKEN ignorado: debe tener al menos 32 caracteres de alta entropía."
    );
  }

  // 2. Tokens preaprovisionados por hash SHA-256 (opcional, sin texto plano en env).
  if (tokensJson && String(tokensJson).trim()) {
    try {
      const parsed = JSON.parse(tokensJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            !item ||
            typeof item.id !== "string" ||
            !/^[a-f0-9]{64}$/i.test(String(item.tokenHash || ""))
          ) {
            continue;
          }
          const filteredScopes = new Set(
            (Array.isArray(item.scopes) ? item.scopes : []).filter((s) => ALL_SCOPES.has(s))
          );
          if (filteredScopes.size === 0) continue;

          sessions.set(item.id, {
            id: item.id,
            deviceName: String(item.label || item.id).slice(0, 64),
            tokenHash: String(item.tokenHash).toLowerCase(),
            scopes: filteredScopes,
            issuedAt: new Date(nowFn()).toISOString(),
            expiresAt: item.expiresAt ? new Date(item.expiresAt).getTime() : null,
            revoked: Boolean(item.revoked),
            type: "provisioned_hash"
          });
        }
      }
    } catch {
      console.warn("[WatchAuth] WATCH_API_TOKENS_JSON inválido; se omitió su carga.");
    }
  }

  function createPairing({
    deviceName = "Huawei Watch GT 5",
    scopes = READ_SCOPES,
    ownerId = "telegram-owner"
  } = {}) {
    const cleanScopes = new Set(
      (Array.isArray(scopes) ? scopes : []).filter((s) => ALL_SCOPES.has(s))
    );
    if (cleanScopes.size === 0) {
      throw new AppError("Debe indicar al menos un permiso válido.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }

    const code = generatePairingCode(8);
    const pairingId = crypto.randomUUID();
    const expiresAt = nowFn() + pairingTtlSeconds * 1000;

    pairingCodes.set(pairingId, {
      pairingId,
      codeHash: sha256Hex(code),
      deviceName: String(deviceName || "Smartwatch").trim().slice(0, 64),
      scopes: cleanScopes,
      ownerId: String(ownerId),
      expiresAt,
      attempts: 0,
      maxAttempts: maxPairingAttempts
    });

    return {
      pairingId,
      code,
      deviceName: String(deviceName || "Smartwatch").trim().slice(0, 64),
      scopes: Array.from(cleanScopes),
      expiresIn: pairingTtlSeconds
    };
  }

  function exchangePairingCode({ pairingCode, deviceName } = {}) {
    if (typeof pairingCode !== "string" || !/^[A-Z0-9]{6,16}$/i.test(pairingCode.trim())) {
      throw new AppError("Código de emparejamiento inválido.", {
        code: "INVALID_PAIRING_CODE",
        httpStatus: 400
      });
    }

    const now = nowFn();
    const incomingHash = sha256Hex(pairingCode.trim().toUpperCase());
    let matchedKey = null;
    let matchedRecord = null;

    for (const [key, record] of pairingCodes.entries()) {
      if (now > record.expiresAt) {
        pairingCodes.delete(key);
        continue;
      }

      if (timingSafeHexEqual(record.codeHash, incomingHash)) {
        matchedKey = key;
        matchedRecord = record;
        break;
      }
    }

    if (!matchedRecord) {
      // Incrementar intentos en códigos activos para evitar fuerza bruta
      for (const [key, record] of pairingCodes.entries()) {
        record.attempts += 1;
        if (record.attempts >= record.maxAttempts) {
          pairingCodes.delete(key);
        }
      }

      throw new AppError("Código de emparejamiento inválido o expirado.", {
        code: "INVALID_PAIRING_CODE",
        httpStatus: 401
      });
    }

    // Consumo atómico del código de emparejamiento
    pairingCodes.delete(matchedKey);

    const rawToken = crypto.randomBytes(32).toString("hex");
    const sessionId = `watch-${crypto.randomBytes(6).toString("hex")}`;
    const issuedAtMs = nowFn();
    const expiresAtMs = issuedAtMs + normalizedTtl * 1000;
    const finalDeviceName =
      typeof deviceName === "string" && deviceName.trim()
        ? deviceName.trim().slice(0, 64)
        : matchedRecord.deviceName;

    sessions.set(sessionId, {
      id: sessionId,
      deviceName: finalDeviceName,
      tokenHash: sha256Hex(rawToken),
      scopes: new Set(matchedRecord.scopes),
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: expiresAtMs,
      revoked: false,
      type: "paired"
    });

    return {
      identityId: sessionId,
      deviceName: finalDeviceName,
      accessToken: rawToken,
      tokenType: "Bearer",
      expiresIn: normalizedTtl,
      expiresAt: new Date(expiresAtMs).toISOString(),
      scopes: Array.from(matchedRecord.scopes)
    };
  }

  function authenticateAuthorizationHeader(authHeader) {
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      throw new AppError("No autorizado", {
        code: "UNAUTHORIZED",
        httpStatus: 401
      });
    }

    const token = authHeader.slice(7).trim();
    if (!token || token.length < 16 || token.length > 512) {
      throw new AppError("No autorizado", {
        code: "UNAUTHORIZED",
        httpStatus: 401
      });
    }

    const incomingHash = sha256Hex(token);
    const now = nowFn();
    let matched = null;

    for (const session of sessions.values()) {
      if (timingSafeHexEqual(session.tokenHash, incomingHash)) {
        matched = session;
      }
    }

    if (!matched || matched.revoked) {
      throw new AppError("No autorizado", {
        code: "UNAUTHORIZED",
        httpStatus: 401
      });
    }

    if (matched.expiresAt !== null && now > matched.expiresAt) {
      throw new AppError("Token expirado", {
        code: "TOKEN_EXPIRED",
        httpStatus: 401
      });
    }

    return {
      identityId: matched.id,
      deviceName: matched.deviceName,
      scopes: new Set(matched.scopes),
      tokenType: matched.type,
      expiresAt: matched.expiresAt ? new Date(matched.expiresAt).toISOString() : null
    };
  }

  function hasScope(auth, requiredScope) {
    return Boolean(auth && auth.scopes && auth.scopes.has(requiredScope));
  }

  function revokeSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return false;
    session.revoked = true;
    return true;
  }

  function revokeAllSessions() {
    let count = 0;
    for (const session of sessions.values()) {
      if (!session.revoked) {
        session.revoked = true;
        count += 1;
      }
    }
    pairingCodes.clear();
    return count;
  }

  function listSessions() {
    const now = nowFn();
    return Array.from(sessions.values()).map((s) => ({
      id: s.id,
      deviceName: s.deviceName,
      type: s.type,
      scopes: Array.from(s.scopes),
      issuedAt: s.issuedAt,
      expiresAt: s.expiresAt ? new Date(s.expiresAt).toISOString() : null,
      active: !s.revoked && (s.expiresAt === null || now <= s.expiresAt),
      revoked: s.revoked
    }));
  }

  return {
    createPairing,
    exchangePairingCode,
    authenticateAuthorizationHeader,
    hasScope,
    revokeSession,
    revokeAllSessions,
    listSessions
  };
}

module.exports = {
  READ_SCOPES,
  WRITE_SCOPES,
  ALL_SCOPES,
  sha256Hex,
  createWatchAuthService
};
