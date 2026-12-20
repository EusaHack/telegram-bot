const express = require("express");
const { AppError } = require("../services/errors");
const { defaultAuditLogger } = require("../services/auditService");
const serverService = require("../services/serverService");
const pm2Service = require("../services/pm2Service");
const logsService = require("../services/logsService");
const ec2Service = require("../services/ec2Service");
const deployService = require("../services/deployService");
const odooService = require("../services/odooService");
const citaService = require("../services/citaService");
const odooDatabaseService = require("../services/odooDatabaseService");
const { createWatchAuthService } = require("../services/watchAuthService");
const { createConfirmationService } = require("../services/confirmationService");
const {
  attachRequestContext,
  sendSuccess,
  sendError
} = require("./middleware/security");
const { createRateLimiter } = require("./middleware/rateLimit");

function parseTrustProxy(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return false;
  }
  const normalized = String(rawValue).trim().toLowerCase();
  if (normalized === "false" || normalized === "0" || normalized === "off") {
    return false;
  }
  if (normalized === "loopback" || normalized === "linklocal" || normalized === "uniquelocal") {
    return normalized;
  }
  if (/^\d+$/.test(normalized)) {
    return Number(normalized);
  }
  // No confiar indiscriminadamente en X-Forwarded-For (ej. "true")
  console.warn(
    `[WatchAPI] WATCH_API_TRUST_PROXY="${rawValue}" no permitido; usando false por seguridad.`
  );
  return false;
}

function createWatchApiApp(options = {}) {
  const env = options.env || process.env;
  const auditLogger = options.auditLogger || defaultAuditLogger;
  const authService = options.authService || createWatchAuthService({
    staticReadToken: env.WATCH_API_READ_TOKEN,
    staticWriteToken: env.WATCH_API_WRITE_TOKEN,
    tokensJson: env.WATCH_API_TOKENS_JSON,
    defaultTokenTtlSeconds: Number(env.WATCH_API_TOKEN_TTL_SECONDS || 86400)
  });

  const confirmationService = options.confirmationService || createConfirmationService({
    confirmationTtlSeconds: Number(env.WATCH_API_CONFIRM_TTL_SECONDS || 120),
    maxAttempts: Number(env.WATCH_API_CONFIRM_MAX_ATTEMPTS || 3),
    auditLogger
  });

  // Notificador de segundo canal (Telegram). Si es null/undefined, las escrituras HTTP
  // quedan bloqueadas de forma segura (503 WRITE_CHANNEL_UNAVAILABLE).
  const confirmationNotifier = options.confirmationNotifier || null;
  const onOperationComplete = options.onOperationComplete || null;

  const services = {
    server: options.services?.server || serverService,
    pm2: options.services?.pm2 || pm2Service,
    logs: options.services?.logs || logsService,
    ec2: options.services?.ec2 || ec2Service,
    deploy: options.services?.deploy || deployService,
    odoo: options.services?.odoo || odooService,
    cita: options.services?.cita || citaService,
    odooDatabase: options.services?.odooDatabase || odooDatabaseService
  };

  const allowOdooDbWrite =
    options.allowOdooDbWrite !== undefined
      ? Boolean(options.allowOdooDbWrite)
      : String(env.WATCH_API_ALLOW_ODOO_DB_WRITE || "false").toLowerCase() === "true";

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", parseTrustProxy(options.trustProxy ?? env.WATCH_API_TRUST_PROXY));

  app.use(attachRequestContext);
  app.use(express.json({ limit: "16kb", strict: true }));

  const nowFn = options.nowFn || (() => Date.now());

  const ipRateLimiter = createRateLimiter({
    windowMs: Number(options.rateLimitWindowMs || env.WATCH_API_RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(options.rateLimitIpMax || env.WATCH_API_RATE_LIMIT_IP_MAX || 60),
    keyGenerator: (req) => `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`,
    nowFn,
    onLimit: (req) => {
      auditLogger.log({
        requestId: req.requestId,
        channel: "watch_http",
        identity: req.auth?.identityId || req.ip || "anonymous",
        operation: `${req.method} ${req.path}`,
        outcome: "rate_limited",
        statusCode: 429,
        durationMs: Date.now() - req.startTimeMs
      });
    }
  });

  const authStrictIpLimiter = createRateLimiter({
    windowMs: Number(options.authRateLimitWindowMs || 60_000),
    max: Number(options.authRateLimitMax || 10),
    keyGenerator: (req) => `auth-ip:${req.ip || req.socket?.remoteAddress || "unknown"}`,
    nowFn
  });

  const identityRateLimiter = createRateLimiter({
    windowMs: Number(options.rateLimitWindowMs || env.WATCH_API_RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(options.rateLimitIdentityMax || env.WATCH_API_RATE_LIMIT_IDENTITY_MAX || 30),
    keyGenerator: (req) => `id:${req.auth?.identityId || "anonymous"}`,
    nowFn,
    onLimit: (req) => {
      auditLogger.log({
        requestId: req.requestId,
        channel: "watch_http",
        identity: req.auth?.identityId || "anonymous",
        operation: `${req.method} ${req.path}`,
        outcome: "rate_limited",
        statusCode: 429,
        durationMs: Date.now() - req.startTimeMs
      });
    }
  });

  const confirmIdentityLimiter = createRateLimiter({
    windowMs: Number(options.confirmRateLimitWindowMs || 60_000),
    max: Number(options.confirmRateLimitMax || 10),
    keyGenerator: (req) => `confirm:${req.auth?.identityId || req.ip || "anonymous"}`,
    nowFn
  });

  app.use(ipRateLimiter);

  function auditRoute(req, operation, outcome, statusCode, meta) {
    auditLogger.log({
      requestId: req.requestId,
      channel: "watch_http",
      identity: req.auth?.identityId || "anonymous",
      operation,
      outcome,
      statusCode,
      durationMs: Date.now() - req.startTimeMs,
      meta
    });
  }

  function requireAuth(req, res, next) {
    try {
      req.auth = authService.authenticateAuthorizationHeader(req.get("authorization"));
      return identityRateLimiter(req, res, next);
    } catch (error) {
      auditRoute(req, `${req.method} ${req.path}`, "denied", 401, {
        reason: error.code || "UNAUTHORIZED"
      });
      return next(error);
    }
  }

  function requireScope(scope) {
    return function scopeMiddleware(req, res, next) {
      if (!authService.hasScope(req.auth, scope)) {
        auditRoute(req, scope, "forbidden", 403, { requiredScope: scope });
        return next(
          new AppError("Permisos insuficientes para esta operación.", {
            code: "FORBIDDEN",
            httpStatus: 403
          })
        );
      }
      return next();
    };
  }

  function asyncHandler(fn) {
    return (req, res, next) => {
      Promise.resolve(fn(req, res, next)).catch(next);
    };
  }

  // Mapa de ejecutores reales reutilizando los servicios compartidos
  const writeExecutors = {
    deploy: async () => {
      const result = await services.deploy.runDeploy();
      return {
        message: "Despliegue completado",
        data: {
          app: result.app,
          status: result.status,
          output: result.sanitizedOutput
        }
      };
    },
    ec2_restart: async () => {
      const result = await services.ec2.rebootEc2();
      return {
        message: `Reinicio EC2 enviado (${result.instanceName})`,
        data: result
      };
    },
    odoo_restart: async () => {
      const result = await services.odoo.restartOdoo({
        comment: "Reinicio solicitado desde Watch API (confirmado por Telegram)"
      });
      if (result.status === "Success") {
        return {
          message: result.healthy
            ? "Odoo reiniciado (HEALTHY)"
            : "SSM finalizado sin ODOO_HEALTHY",
          data: result
        };
      }
      if (result.status === "TimedOut") {
        return {
          message: "SSM sin resultado tras 3 min",
          data: result
        };
      }
      throw new AppError(`Error al reiniciar Odoo (${result.status}).`, {
        code: "ODOO_RESTART_FAILED",
        httpStatus: 503
      });
    },
    cita_update: async (args) => {
      const result = await services.cita.updateCitaState({
        appointmentId: args.appointmentId,
        state: args.state
      });
      if (!result.ok) {
        throw new AppError(result.message || "No se pudo actualizar la cita.", {
          code: "CITA_UPDATE_REJECTED",
          httpStatus: 409
        });
      }
      return {
        message: `Cita ${result.appointmentId}: ${result.previousState} -> ${result.newState}`,
        data: {
          appointmentId: result.appointmentId,
          previousState: result.previousState,
          newState: result.newState
        }
      };
    },
    odoo_db_fecha_update: async (args) => {
      const result = await services.odooDatabase.updateOdooDateParameter({
        date: args.date,
        parameterKey: args.parameterKey,
        allowLicenseKeys: false
      });
      if (!result.updated) {
        throw new AppError("Parámetro de prueba no encontrado en PostgreSQL.", {
          code: "PARAMETER_NOT_FOUND",
          httpStatus: 404
        });
      }
      return {
        message: `Parámetro ${result.key} actualizado a ${result.value}`,
        data: {
          key: result.key,
          value: result.value
        }
      };
    }
  };

  const router = express.Router();

  // --- Health (estado mínimo, sin detalles internos) ---
  router.get("/health", (req, res) => {
    auditRoute(req, "health:read", "success", 200);
    return sendSuccess(res, {
      status: 200,
      message: "OK",
      data: { status: "ok" }
    });
  });

  // --- Autenticación y emparejamiento del smartwatch ---
  router.post(
    "/auth/pair",
    authStrictIpLimiter,
    asyncHandler(async (req, res) => {
      const { pairingCode, deviceName } = req.body || {};
      const session = authService.exchangePairingCode({ pairingCode, deviceName });
      auditRoute(req, "auth:pair", "success", 200, {
        pairedIdentity: session.identityId,
        scopes: session.scopes
      });
      return sendSuccess(res, {
        status: 200,
        message: "Dispositivo emparejado",
        data: session
      });
    })
  );

  router.post(
    "/auth/revoke",
    requireAuth,
    asyncHandler(async (req, res) => {
      authService.revokeSession(req.auth.identityId);
      auditRoute(req, "auth:revoke", "success", 200);
      return sendSuccess(res, {
        status: 200,
        message: "Token revocado",
        data: { identityId: req.auth.identityId, revoked: true }
      });
    })
  );

  // --- Endpoints de LECTURA ---
  router.get(
    "/server",
    requireAuth,
    requireScope("server:read"),
    asyncHandler(async (req, res) => {
      const data = await services.server.getServerStatus();
      const message = services.server.formatServerCompact(data);
      auditRoute(req, "server:read", "success", 200);
      return sendSuccess(res, { status: 200, message, data });
    })
  );

  router.get(
    "/pm2",
    requireAuth,
    requireScope("pm2:read"),
    asyncHandler(async (req, res) => {
      const data = await services.pm2.getPm2Processes();
      const message = services.pm2.formatPm2Compact(data);
      auditRoute(req, "pm2:read", "success", 200, { count: data.count });
      return sendSuccess(res, { status: 200, message, data });
    })
  );

  router.get(
    "/logs",
    requireAuth,
    requireScope("logs:read"),
    asyncHandler(async (req, res) => {
      const linesParam = req.query.lines;
      const appKey = req.query.app !== undefined ? String(req.query.app) : "api";
      const data = await services.logs.getAppLogs({ lines: linesParam, appKey });
      const preview = data.lines
        .filter(line => typeof line === "string")
        .map(line => line.trim())
        .filter(line => line && !/\binject(?:ed|ing) env\b.*\bfrom\s+\.env\b/i.test(line))
        .slice(-3)
        .map(line => line.length > 28 ? line.slice(0, 25) + "..." : line);

      const message = preview.length ? preview.join("\n") : "Sin avisos recientes";

      auditRoute(req, "logs:read", "success", 200, {
        app: data.app,
        requestedLines: data.requestedLines,
        returnedLines: data.returnedLines
      });

      return sendSuccess(res, {
        status: 200,
        message,
        data: {
          app: data.app,
          requestedLines: data.requestedLines,
          returnedLines: data.returnedLines,
          truncated: data.truncated,
          lines: data.lines
        }
      });
    })
  );

  router.get(
    "/ec2/status",
    requireAuth,
    requireScope("ec2:read"),
    asyncHandler(async (req, res) => {
      const data = await services.ec2.getEc2Status();
      const message = services.ec2.formatEc2StatusCompact(data);
      auditRoute(req, "ec2:read", "success", 200, { state: data.state });
      return sendSuccess(res, { status: 200, message, data });
    })
  );

  router.get(
    "/odoo/db/fecha",
    requireAuth,
    requireScope("odoo:db:read"),
    asyncHandler(async (req, res) => {
      const data = await services.odooDatabase.getOdooDateParameter({
        parameterKey: services.odooDatabase.DEFAULT_READ_PARAM
      });
      const message = services.odooDatabase.formatOdooDateCompact(data);
      auditRoute(req, "odoo:db:read", "success", 200, { found: data.found, key: data.key });
      return sendSuccess(res, {
        status: 200,
        message,
        data: {
          found: data.found,
          key: data.key,
          value: data.value
        }
      });
    })
  );

  // --- Endpoints de ESCRITURA (requieren confirmación 2FA por Telegram) ---
  router.post(
    "/deploy",
    requireAuth,
    requireScope("deploy:write"),
    asyncHandler(async (req, res) => {
      if (services.deploy.isDeployInProgress()) {
        throw new AppError("Ya existe un despliegue en proceso.", {
          code: "OPERATION_IN_PROGRESS",
          httpStatus: 409
        });
      }

      const pending = await confirmationService.requestConfirmation({
        identityId: req.auth.identityId,
        operation: "deploy",
        args: {},
        idempotencyKey: req.get("idempotency-key"),
        summary: "Despliegue de telegram-admin (scripts/deploy.sh)",
        requestId: req.requestId,
        notifier: confirmationNotifier
      });

      auditRoute(req, "deploy:write", "pending_confirmation", 202, {
        operationId: pending.operationId,
        replayed: pending.replayed
      });

      return sendSuccess(res, {
        status: 202,
        message: "Confirma la operación con el código enviado a Telegram",
        data: {
          operationId: pending.operationId,
          status: pending.status,
          expiresIn: pending.expiresIn,
          confirmationChannel: pending.confirmationChannel
        }
      });
    })
  );

  router.post(
    "/ec2/restart",
    requireAuth,
    requireScope("ec2:restart"),
    asyncHandler(async (req, res) => {
      if (services.ec2.isEc2RebootInProgress()) {
        throw new AppError("Ya hay un reinicio EC2 en proceso.", {
          code: "OPERATION_IN_PROGRESS",
          httpStatus: 409
        });
      }

      const pending = await confirmationService.requestConfirmation({
        identityId: req.auth.identityId,
        operation: "ec2_restart",
        args: {},
        idempotencyKey: req.get("idempotency-key"),
        summary: `Reinicio EC2 ${services.ec2.INSTANCE_NAME} (${services.ec2.INSTANCE_ID})`,
        requestId: req.requestId,
        notifier: confirmationNotifier
      });

      auditRoute(req, "ec2:restart", "pending_confirmation", 202, {
        operationId: pending.operationId,
        replayed: pending.replayed
      });

      return sendSuccess(res, {
        status: 202,
        message: "Confirma la operación con el código enviado a Telegram",
        data: {
          operationId: pending.operationId,
          status: pending.status,
          expiresIn: pending.expiresIn,
          confirmationChannel: pending.confirmationChannel
        }
      });
    })
  );

  router.post(
    "/odoo/restart",
    requireAuth,
    requireScope("odoo:restart"),
    asyncHandler(async (req, res) => {
      if (services.odoo.isOdooRestartInProgress()) {
        throw new AppError("Ya hay un reinicio de Odoo en proceso.", {
          code: "OPERATION_IN_PROGRESS",
          httpStatus: 409
        });
      }

      const pending = await confirmationService.requestConfirmation({
        identityId: req.auth.identityId,
        operation: "odoo_restart",
        args: {},
        idempotencyKey: req.get("idempotency-key"),
        summary: `Reinicio Odoo SSM (${services.odoo.CONTAINER_NAME} en ${services.odoo.INSTANCE_NAME})`,
        requestId: req.requestId,
        notifier: confirmationNotifier
      });

      auditRoute(req, "odoo:restart", "pending_confirmation", 202, {
        operationId: pending.operationId,
        replayed: pending.replayed
      });

      return sendSuccess(res, {
        status: 202,
        message: "Confirma la operación con el código enviado a Telegram",
        data: {
          operationId: pending.operationId,
          status: pending.status,
          expiresIn: pending.expiresIn,
          confirmationChannel: pending.confirmationChannel
        }
      });
    })
  );

  router.post(
    "/cita",
    requireAuth,
    requireScope("cita:write"),
    asyncHandler(async (req, res) => {
      const { appointmentId, state } = req.body || {};
      const validated = services.cita.validateCitaInput(appointmentId, state);

      const pending = await confirmationService.requestConfirmation({
        identityId: req.auth.identityId,
        operation: "cita_update",
        args: validated,
        idempotencyKey: req.get("idempotency-key"),
        summary: `Cambiar cita #${validated.appointmentId} a estado "${validated.state}"`,
        requestId: req.requestId,
        notifier: confirmationNotifier
      });

      auditRoute(req, "cita:write", "pending_confirmation", 202, {
        operationId: pending.operationId,
        appointmentId: validated.appointmentId,
        state: validated.state,
        replayed: pending.replayed
      });

      return sendSuccess(res, {
        status: 202,
        message: "Confirma la operación con el código enviado a Telegram",
        data: {
          operationId: pending.operationId,
          status: pending.status,
          expiresIn: pending.expiresIn,
          confirmationChannel: pending.confirmationChannel
        }
      });
    })
  );

  router.post(
    "/odoo/db/fecha",
    requireAuth,
    requireScope("odoo:db:write"),
    asyncHandler(async (req, res) => {
      if (!allowOdooDbWrite) {
        auditRoute(req, "odoo:db:write", "disabled", 403);
        throw new AppError(
          "Actualización de fecha por HTTP deshabilitada hasta autorización explícita del parámetro de prueba.",
          {
            code: "OPERATION_DISABLED",
            httpStatus: 403
          }
        );
      }

      const { date } = req.body || {};
      const validatedDate = services.odooDatabase.validateRealIsoDate(date);
      const safeParamKey = services.odooDatabase.resolveAuthorizedWatchTestParam(env);

      const pending = await confirmationService.requestConfirmation({
        identityId: req.auth.identityId,
        operation: "odoo_db_fecha_update",
        args: { date: validatedDate, parameterKey: safeParamKey },
        idempotencyKey: req.get("idempotency-key"),
        summary: `Actualizar parámetro de prueba "${safeParamKey}" a ${validatedDate}`,
        requestId: req.requestId,
        notifier: confirmationNotifier
      });

      auditRoute(req, "odoo:db:write", "pending_confirmation", 202, {
        operationId: pending.operationId,
        parameterKey: safeParamKey,
        replayed: pending.replayed
      });

      return sendSuccess(res, {
        status: 202,
        message: "Confirma la operación con el código enviado a Telegram",
        data: {
          operationId: pending.operationId,
          status: pending.status,
          expiresIn: pending.expiresIn,
          confirmationChannel: pending.confirmationChannel
        }
      });
    })
  );

  // --- Endpoints DIRECTOS sin código de confirmación (requieren token con permiso de escritura) ---
  const directWriteLimiter = createRateLimiter({
    windowMs: Number(options.directWriteRateLimitWindowMs || 60_000),
    max: Number(options.directWriteRateLimitMax || 10),
    keyGenerator: (req) => `direct-write:${req.auth?.identityId || req.ip || "anonymous"}`,
    nowFn
  });

  // Sin parámetros: reinicio EC2 inmediato
  router.post(
    "/direct/ec2/restart",
    requireAuth,
    requireScope("ec2:restart"),
    directWriteLimiter,
    asyncHandler(async (req, res) => {
      const result = await services.ec2.rebootEc2();
      auditRoute(req, "direct:ec2:restart", "success", 200, {
        instanceId: result.instanceId
      });
      return sendSuccess(res, {
        status: 200,
        message: `Reinicio EC2 enviado (${result.instanceName})`,
        data: result
      });
    })
  );

  // Sin parámetros: reinicio de Odoo vía AWS SSM inmediato (espera CommandId y sigue en segundo plano)
  router.post(
    "/direct/odoo/restart",
    requireAuth,
    requireScope("odoo:restart"),
    directWriteLimiter,
    asyncHandler(async (req, res) => {
      if (services.odoo.isOdooRestartInProgress()) {
        throw new AppError("Ya hay un reinicio de Odoo en proceso.", {
          code: "OPERATION_IN_PROGRESS",
          httpStatus: 409
        });
      }

      const tracked = confirmationService.startDirectOperation({
        identityId: req.auth.identityId,
        operation: "direct_odoo_restart",
        requestId: req.requestId,
        initialMessage: "Reinicio de Odoo enviado a AWS SSM"
      });

      let resolveSent;
      let rejectSent;
      const commandSentPromise = new Promise((resolve, reject) => {
        resolveSent = resolve;
        rejectSent = reject;
      });
      let sentSettled = false;

      const execution = services.odoo
        .restartOdoo({
          comment: "Reinicio directo solicitado desde Watch API",
          onCommandSent: (commandId) => {
            tracked.updateData({ commandId }, `Reinicio Odoo en curso (${commandId})`);
            if (!sentSettled) {
              sentSettled = true;
              resolveSent(commandId);
            }
          }
        })
        .then((result) => {
          if (!sentSettled) {
            sentSettled = true;
            resolveSent(result.commandId || null);
          }

          if (result.status === "Success") {
            tracked.markSucceeded({
              message: result.healthy
                ? "Odoo reiniciado (HEALTHY)"
                : "SSM finalizado sin ODOO_HEALTHY",
              data: result
            });
          } else if (result.status === "TimedOut") {
            tracked.markSucceeded({
              message: "SSM sin resultado tras 3 min",
              data: result
            });
          } else {
            tracked.markFailed(
              new AppError(`Error al reiniciar Odoo (${result.status}).`, {
                code: "ODOO_RESTART_FAILED",
                httpStatus: 503
              })
            );
          }
        })
        .catch((error) => {
          tracked.markFailed(error);
          if (!sentSettled) {
            sentSettled = true;
            rejectSent(error);
          }
        });

      // Evitar rechazo no capturado si falla después de responder al cliente
      execution.catch(() => {});

      const commandId = await commandSentPromise;

      auditRoute(req, "direct:odoo:restart", "accepted", 202, {
        operationId: tracked.operationId,
        commandId
      });

      return sendSuccess(res, {
        status: 202,
        message: commandId
          ? `Reinicio Odoo enviado (${commandId})`
          : "Reinicio Odoo enviado",
        data: {
          operationId: tracked.operationId,
          commandId,
          status: "running",
          pollUrl: tracked.pollUrl
        }
      });
    })
  );

  // Sin parámetros: despliegue inmediato (scripts/deploy.sh) en segundo plano con seguimiento
  router.post(
    "/direct/deploy",
    requireAuth,
    requireScope("deploy:write"),
    directWriteLimiter,
    asyncHandler(async (req, res) => {
      if (services.deploy.isDeployInProgress()) {
        throw new AppError("Ya existe un despliegue en proceso.", {
          code: "OPERATION_IN_PROGRESS",
          httpStatus: 409
        });
      }

      const tracked = confirmationService.startDirectOperation({
        identityId: req.auth.identityId,
        operation: "direct_deploy",
        requestId: req.requestId,
        initialMessage: "Despliegue en ejecución"
      });

      Promise.resolve()
        .then(() => services.deploy.runDeploy())
        .then((result) => {
          tracked.markSucceeded({
            message: "Despliegue completado",
            data: {
              app: result.app,
              status: result.status,
              output: result.sanitizedOutput
            }
          });
        })
        .catch((error) => {
          tracked.markFailed(error);
        });

      auditRoute(req, "direct:deploy", "accepted", 202, {
        operationId: tracked.operationId
      });

      return sendSuccess(res, {
        status: 202,
        message: "Despliegue iniciado",
        data: {
          operationId: tracked.operationId,
          status: "running",
          pollUrl: tracked.pollUrl
        }
      });
    })
  );

  // Con parámetros: cambiar estado de cita inmediatamente
  router.post(
    "/direct/cita",
    requireAuth,
    requireScope("cita:write"),
    directWriteLimiter,
    asyncHandler(async (req, res) => {
      const { appointmentId, state } = req.body || {};
      const validated = services.cita.validateCitaInput(appointmentId, state);
      const result = await services.cita.updateCitaState(validated);

      if (!result.ok) {
        auditRoute(req, "direct:cita:write", "rejected", 409, {
          appointmentId: validated.appointmentId,
          state: validated.state
        });
        throw new AppError(result.message || "No se pudo actualizar la cita.", {
          code: "CITA_UPDATE_REJECTED",
          httpStatus: 409
        });
      }

      auditRoute(req, "direct:cita:write", "success", 200, {
        appointmentId: result.appointmentId,
        state: result.newState
      });

      return sendSuccess(res, {
        status: 200,
        message: `Cita ${result.appointmentId}: ${result.previousState} -> ${result.newState}`,
        data: {
          appointmentId: result.appointmentId,
          previousState: result.previousState,
          newState: result.newState
        }
      });
    })
  );

  // Con parámetro: actualizar fecha del parámetro de prueba autorizado en PostgreSQL Odoo
  router.post(
    "/direct/odoo/db/fecha",
    requireAuth,
    requireScope("odoo:db:write"),
    directWriteLimiter,
    asyncHandler(async (req, res) => {
      if (!allowOdooDbWrite) {
        auditRoute(req, "direct:odoo:db:write", "disabled", 403);
        throw new AppError(
          "Actualización de fecha por HTTP deshabilitada hasta autorización explícita del parámetro de prueba (WATCH_API_ALLOW_ODOO_DB_WRITE=true).",
          {
            code: "OPERATION_DISABLED",
            httpStatus: 403
          }
        );
      }

      const { date } = req.body || {};
      const validatedDate = services.odooDatabase.validateRealIsoDate(date);
      const safeParamKey = services.odooDatabase.resolveAuthorizedWatchTestParam(env);

      const result = await services.odooDatabase.updateOdooDateParameter({
        date: validatedDate,
        parameterKey: safeParamKey,
        allowLicenseKeys: false
      });

      if (!result.updated) {
        throw new AppError("Parámetro de prueba no encontrado en PostgreSQL.", {
          code: "PARAMETER_NOT_FOUND",
          httpStatus: 404
        });
      }

      auditRoute(req, "direct:odoo:db:write", "success", 200, {
        parameterKey: result.key
      });

      return sendSuccess(res, {
        status: 200,
        message: `Parámetro ${result.key} actualizado a ${result.value}`,
        data: {
          key: result.key,
          value: result.value
        }
      });
    })
  );

  // --- Confirmación de operaciones pendientes ---
  router.post(
    "/confirm",
    requireAuth,
    requireScope("operations:confirm"),
    confirmIdentityLimiter,
    asyncHandler(async (req, res) => {
      const { operationId, code } = req.body || {};
      const started = confirmationService.confirmAndRun({
        identityId: req.auth.identityId,
        operationId,
        code,
        requestId: req.requestId,
        executorMap: writeExecutors,
        onComplete: onOperationComplete
      });

      auditRoute(req, "operations:confirm", "confirmed", 202, {
        operationId: started.operationId,
        targetOperation: started.operation
      });

      return sendSuccess(res, {
        status: 202,
        message: "Operación confirmada y en ejecución",
        data: {
          operationId: started.operationId,
          operation: started.operation,
          status: started.status,
          pollUrl: started.pollUrl
        }
      });
    })
  );

  // --- Estado de operación asíncrona ---
  router.get(
    "/operations/:id",
    requireAuth,
    requireScope("operations:read"),
    asyncHandler(async (req, res) => {
      const op = confirmationService.getOperation({
        identityId: req.auth.identityId,
        operationId: req.params.id
      });

      auditRoute(req, "operations:read", "success", 200, {
        operationId: op.operationId,
        status: op.status
      });

      return sendSuccess(res, {
        status: 200,
        message: op.message,
        data: op
      });
    })
  );

  app.use("/api/v1", router);

  // Ruta no encontrada
  app.use((req, res) => {
    return sendError(res, {
      status: 404,
      message: "Recurso no encontrado",
      code: "NOT_FOUND"
    });
  });

  // Manejador global de errores (nunca expone stack traces)
  app.use((err, req, res, _next) => {
    if (err && err.type === "entity.parse.failed") {
      return sendError(res, {
        status: 400,
        message: "Cuerpo JSON inválido.",
        code: "INVALID_JSON"
      });
    }

    if (err && err.type === "entity.too.large") {
      return sendError(res, {
        status: 400,
        message: "El cuerpo de la solicitud excede el tamaño máximo permitido.",
        code: "PAYLOAD_TOO_LARGE"
      });
    }

    if (err instanceof AppError) {
      if (err.httpStatus >= 500) {
        auditRoute(req, `${req.method} ${req.path}`, "error", err.httpStatus, {
          errorCode: err.code
        });
      }
      return sendError(res, {
        status: err.httpStatus,
        message: err.message,
        code: err.code,
        details: err.details
      });
    }

    console.error(`[WatchAPI ${req.requestId}] Error no controlado:`, err?.message || err);
    auditRoute(req, `${req.method} ${req.path}`, "error", 500, {
      errorCode: "INTERNAL_ERROR"
    });

    return sendError(res, {
      status: 500,
      message: "Error interno del servidor.",
      code: "INTERNAL_ERROR"
    });
  });

  return {
    app,
    authService,
    confirmationService
  };
}

module.exports = {
  createWatchApiApp,
  parseTrustProxy
};
