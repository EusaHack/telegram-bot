const crypto = require("node:crypto");
const { AppError } = require("./errors");

const DEFAULT_CONFIRMATION_TTL_SECONDS = 120;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const MAX_STORED_OPERATIONS = 500;

function canonicalizeArgs(args) {
  if (args === null || args === undefined) return "{}";
  if (typeof args !== "object") return JSON.stringify(args);
  if (Array.isArray(args)) {
    return JSON.stringify(args.map((item) => JSON.parse(canonicalizeArgs(item))));
  }
  const sorted = {};
  for (const key of Object.keys(args).sort()) {
    sorted[key] = args[key];
  }
  return JSON.stringify(sorted);
}

function hashCodeWithSalt(code, salt) {
  return crypto
    .createHmac("sha256", salt)
    .update(String(code), "utf8")
    .digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function validateIdempotencyKey(rawKey) {
  if (rawKey === undefined || rawKey === null || rawKey === "") {
    return null;
  }
  if (typeof rawKey !== "string") {
    throw new AppError("Encabezado Idempotency-Key inválido.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }
  const key = rawKey.trim();
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
    throw new AppError(
      "Idempotency-Key debe tener entre 8 y 128 caracteres alfanuméricos o . _ : -",
      {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      }
    );
  }
  return key;
}

function createConfirmationService({
  confirmationTtlSeconds = DEFAULT_CONFIRMATION_TTL_SECONDS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  idempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
  nowFn = () => Date.now(),
  auditLogger = null
} = {}) {
  const pendingOperations = new Map();
  const operations = new Map();
  const idempotencyRecords = new Map();

  function cleanupExpired() {
    const now = nowFn();

    for (const [opId, pending] of pendingOperations.entries()) {
      if (now > pending.expiresAt) {
        pendingOperations.delete(opId);
        const op = operations.get(opId);
        if (op && op.status === "pending_confirmation") {
          op.status = "expired";
          op.message = "Confirmación expirada";
          op.finishedAt = new Date(now).toISOString();
        }
      }
    }

    for (const [key, rec] of idempotencyRecords.entries()) {
      if (now > rec.expiresAt) {
        idempotencyRecords.delete(key);
      }
    }

    if (operations.size > MAX_STORED_OPERATIONS) {
      const excess = operations.size - MAX_STORED_OPERATIONS;
      let removed = 0;
      for (const key of operations.keys()) {
        if (!pendingOperations.has(key)) {
          operations.delete(key);
          removed += 1;
          if (removed >= excess) break;
        }
      }
    }
  }

  async function requestConfirmation({
    identityId,
    operation,
    args = {},
    idempotencyKey = null,
    summary,
    requestId = null,
    notifier
  }) {
    cleanupExpired();

    if (typeof notifier !== "function") {
      throw new AppError(
        "Canal de confirmación independiente (Telegram) no disponible; escrituras HTTP deshabilitadas.",
        {
          code: "WRITE_CHANNEL_UNAVAILABLE",
          httpStatus: 503
        }
      );
    }

    const cleanIdempotencyKey = validateIdempotencyKey(idempotencyKey);
    const argsCanonical = canonicalizeArgs(args);

    if (cleanIdempotencyKey) {
      const idemMapKey = `${identityId}:${cleanIdempotencyKey}`;
      const existing = idempotencyRecords.get(idemMapKey);
      if (existing) {
        if (existing.operation !== operation || existing.argsCanonical !== argsCanonical) {
          throw new AppError(
            "Idempotency-Key ya fue usada para una operación o argumentos distintos.",
            {
              code: "IDEMPOTENCY_CONFLICT",
              httpStatus: 409
            }
          );
        }

        const existingOp = operations.get(existing.operationId);
        if (existingOp) {
          const pending = pendingOperations.get(existing.operationId);
          const remainingSeconds = pending
            ? Math.max(0, Math.ceil((pending.expiresAt - nowFn()) / 1000))
            : 0;

          return {
            replayed: true,
            operationId: existingOp.operationId,
            status: existingOp.status,
            expiresIn: remainingSeconds,
            confirmationChannel: "telegram"
          };
        }
      }
    }

    const operationId = crypto.randomUUID();
    const code = crypto.randomInt(100000, 1000000).toString();
    const salt = crypto.randomBytes(16).toString("hex");
    const now = nowFn();
    const expiresAt = now + confirmationTtlSeconds * 1000;

    const pendingRecord = {
      operationId,
      identityId,
      operation,
      args,
      argsCanonical,
      codeHash: hashCodeWithSalt(code, salt),
      salt,
      expiresAt,
      attempts: 0,
      maxAttempts,
      status: "pending_confirmation",
      requestId
    };

    const opRecord = {
      operationId,
      identityId,
      operation,
      status: "pending_confirmation",
      message: "Pendiente de confirmación por Telegram",
      data: null,
      error: null,
      createdAt: new Date(now).toISOString(),
      startedAt: null,
      finishedAt: null,
      durationMs: null
    };

    pendingOperations.set(operationId, pendingRecord);
    operations.set(operationId, opRecord);

    try {
      await notifier({
        operationId,
        operation,
        summary,
        code,
        expiresIn: confirmationTtlSeconds
      });
    } catch (error) {
      pendingOperations.delete(operationId);
      operations.delete(operationId);
      console.error("Error enviando confirmación por Telegram:", error.message || error);
      throw new AppError(
        "No se pudo enviar el código de confirmación por Telegram.",
        {
          code: "CONFIRMATION_DELIVERY_FAILED",
          httpStatus: 503
        }
      );
    }

    if (cleanIdempotencyKey) {
      const idemMapKey = `${identityId}:${cleanIdempotencyKey}`;
      idempotencyRecords.set(idemMapKey, {
        operationId,
        operation,
        argsCanonical,
        expiresAt: now + idempotencyTtlMs
      });
    }

    return {
      replayed: false,
      operationId,
      status: "pending_confirmation",
      expiresIn: confirmationTtlSeconds,
      confirmationChannel: "telegram"
    };
  }

  function confirmAndRun({
    identityId,
    operationId,
    code,
    requestId = null,
    executorMap,
    onComplete = null
  }) {
    cleanupExpired();

    if (typeof operationId !== "string" || !operationId.trim()) {
      throw new AppError("operationId es obligatorio.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }

    if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) {
      throw new AppError("El código de confirmación debe tener 6 dígitos.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }

    const opId = operationId.trim();
    const existingOp = operations.get(opId);

    if (!existingOp || existingOp.identityId !== identityId) {
      throw new AppError("Operación no encontrada.", {
        code: "OPERATION_NOT_FOUND",
        httpStatus: 404
      });
    }

    const pending = pendingOperations.get(opId);
    if (!pending) {
      if (existingOp.status === "expired") {
        throw new AppError("La confirmación ha expirado.", {
          code: "CONFIRMATION_EXPIRED",
          httpStatus: 409
        });
      }
      if (existingOp.status === "cancelled_max_attempts") {
        throw new AppError("Se superó el límite de intentos de confirmación.", {
          code: "CONFIRMATION_MAX_ATTEMPTS",
          httpStatus: 403
        });
      }
      throw new AppError("La operación ya fue confirmada o consumida.", {
        code: "OPERATION_ALREADY_CONSUMED",
        httpStatus: 409
      });
    }

    const now = nowFn();
    if (now > pending.expiresAt) {
      pendingOperations.delete(opId);
      existingOp.status = "expired";
      existingOp.message = "Confirmación expirada";
      existingOp.finishedAt = new Date(now).toISOString();
      throw new AppError("La confirmación ha expirado.", {
        code: "CONFIRMATION_EXPIRED",
        httpStatus: 409
      });
    }

    if (pending.status !== "pending_confirmation") {
      throw new AppError("La operación ya fue confirmada o consumida.", {
        code: "OPERATION_ALREADY_CONSUMED",
        httpStatus: 409
      });
    }

    const expectedHash = hashCodeWithSalt(code.trim(), pending.salt);
    if (!timingSafeHexEqual(pending.codeHash, expectedHash)) {
      pending.attempts += 1;
      if (pending.attempts >= pending.maxAttempts) {
        pendingOperations.delete(opId);
        existingOp.status = "cancelled_max_attempts";
        existingOp.message = "Confirmación cancelada por exceder intentos";
        existingOp.finishedAt = new Date(now).toISOString();
        throw new AppError("Se superó el límite de intentos de confirmación.", {
          code: "CONFIRMATION_MAX_ATTEMPTS",
          httpStatus: 403
        });
      }

      throw new AppError("Código de confirmación incorrecto.", {
        code: "INVALID_CONFIRMATION_CODE",
        httpStatus: 400
      });
    }

    const executor = executorMap && executorMap[pending.operation];
    if (typeof executor !== "function") {
      throw new AppError("Operación no soportada para ejecución.", {
        code: "OPERATION_UNSUPPORTED",
        httpStatus: 400
      });
    }

    // Consumo atómico síncrono antes de cualquier operación asíncrona
    pending.status = "consumed";
    pendingOperations.delete(opId);

    const startedMs = nowFn();
    existingOp.status = "running";
    existingOp.message = "Operación confirmada y en ejecución";
    existingOp.startedAt = new Date(startedMs).toISOString();

    const executionPromise = Promise.resolve()
      .then(() => executor(pending.args, { operationId: opId, identityId, requestId }))
      .then((result) => {
        const endMs = nowFn();
        existingOp.status = "succeeded";
        existingOp.message = result?.message || "Operación completada";
        existingOp.data = result?.data ?? null;
        existingOp.finishedAt = new Date(endMs).toISOString();
        existingOp.durationMs = Math.max(0, endMs - startedMs);

        if (auditLogger) {
          auditLogger.log({
            requestId,
            channel: "watch_http",
            identity: identityId,
            operation: pending.operation,
            outcome: "succeeded",
            statusCode: 200,
            durationMs: existingOp.durationMs,
            meta: { operationId: opId }
          });
        }

        if (typeof onComplete === "function") {
          return Promise.resolve(onComplete(existingOp)).catch(() => {});
        }
      })
      .catch((error) => {
        const endMs = nowFn();
        existingOp.status = "failed";
        existingOp.message =
          error instanceof AppError ? error.message : "Error ejecutando la operación.";
        existingOp.error = {
          code: error instanceof AppError ? error.code : "EXECUTION_ERROR"
        };
        existingOp.finishedAt = new Date(endMs).toISOString();
        existingOp.durationMs = Math.max(0, endMs - startedMs);

        if (auditLogger) {
          auditLogger.log({
            requestId,
            channel: "watch_http",
            identity: identityId,
            operation: pending.operation,
            outcome: "failed",
            statusCode: error instanceof AppError ? error.httpStatus : 500,
            durationMs: existingOp.durationMs,
            meta: { operationId: opId, errorCode: existingOp.error.code }
          });
        }

        if (typeof onComplete === "function") {
          return Promise.resolve(onComplete(existingOp)).catch(() => {});
        }
      });

    return {
      operationId: opId,
      operation: pending.operation,
      status: "running",
      pollUrl: `/api/v1/operations/${opId}`,
      _executionPromise: executionPromise
    };
  }

  function getOperation({ identityId, operationId }) {
    cleanupExpired();

    if (typeof operationId !== "string" || !operationId.trim()) {
      throw new AppError("Identificador de operación inválido.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }

    const op = operations.get(operationId.trim());
    if (!op || op.identityId !== identityId) {
      throw new AppError("Operación no encontrada.", {
        code: "OPERATION_NOT_FOUND",
        httpStatus: 404
      });
    }

    return {
      operationId: op.operationId,
      operation: op.operation,
      status: op.status,
      message: op.message,
      data: op.data,
      error: op.error,
      createdAt: op.createdAt,
      startedAt: op.startedAt,
      finishedAt: op.finishedAt,
      durationMs: op.durationMs
    };
  }

  function startDirectOperation({
    identityId,
    operation,
    requestId = null,
    initialMessage = "Operación en ejecución"
  }) {
    cleanupExpired();

    const operationId = crypto.randomUUID();
    const now = nowFn();
    const record = {
      operationId,
      identityId,
      operation,
      status: "running",
      message: initialMessage,
      data: null,
      error: null,
      createdAt: new Date(now).toISOString(),
      startedAt: new Date(now).toISOString(),
      finishedAt: null,
      durationMs: null
    };

    operations.set(operationId, record);

    return {
      operationId,
      pollUrl: `/api/v1/operations/${operationId}`,
      updateData(data, message) {
        if (data !== undefined) record.data = data;
        if (message !== undefined) record.message = message;
      },
      markSucceeded({ message = "Operación completada", data = null } = {}) {
        const endMs = nowFn();
        record.status = "succeeded";
        record.message = message;
        record.data = data;
        record.finishedAt = new Date(endMs).toISOString();
        record.durationMs = Math.max(0, endMs - now);

        if (auditLogger) {
          auditLogger.log({
            requestId,
            channel: "watch_http",
            identity: identityId,
            operation,
            outcome: "succeeded",
            statusCode: 200,
            durationMs: record.durationMs,
            meta: { operationId }
          });
        }
      },
      markFailed(error) {
        const endMs = nowFn();
        record.status = "failed";
        record.message =
          error instanceof AppError ? error.message : "Error ejecutando la operación.";
        record.error = {
          code: error instanceof AppError ? error.code : "EXECUTION_ERROR"
        };
        record.finishedAt = new Date(endMs).toISOString();
        record.durationMs = Math.max(0, endMs - now);

        if (auditLogger) {
          auditLogger.log({
            requestId,
            channel: "watch_http",
            identity: identityId,
            operation,
            outcome: "failed",
            statusCode: error instanceof AppError ? error.httpStatus : 500,
            durationMs: record.durationMs,
            meta: { operationId, errorCode: record.error.code }
          });
        }
      }
    };
  }

  return {
    requestConfirmation,
    confirmAndRun,
    startDirectOperation,
    getOperation
  };
}

module.exports = {
  DEFAULT_CONFIRMATION_TTL_SECONDS,
  DEFAULT_MAX_ATTEMPTS,
  validateIdempotencyKey,
  createConfirmationService
};
