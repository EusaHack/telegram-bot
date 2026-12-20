const test = require("node:test");
const assert = require("node:assert/strict");

const { createWatchApiApp } = require("../api/app");
const { startWatchApiServer } = require("../api/server");
const { createWatchAuthService, READ_SCOPES, WRITE_SCOPES } = require("../services/watchAuthService");
const { createConfirmationService } = require("../services/confirmationService");
const { createAuditLogger } = require("../services/auditService");
const { AppError } = require("../services/errors");
const { createRuntime } = require("../bot");

const STATIC_READ_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef";

function buildMockServices() {
  const calls = {
    deploy: 0,
    ec2Reboot: 0,
    odooRestart: 0,
    cita: [],
    odooDbWrite: []
  };

  const services = {
    calls,
    server: {
      getServerStatus: async () => ({
        hostname: "FrontProduction",
        cpu: { cores: 4, loadAverage1m: 0.31 },
        ram: { usedBytes: 2e9, freeBytes: 6e9, totalBytes: 8e9, usedGb: 2, totalGb: 8, usedPercent: 25 },
        disk: { raw: "/dev/root 50G 15G 35G 30% /", filesystem: "/dev/root", size: "50G", used: "15G", available: "35G", usePercent: "30%", mount: "/" },
        uptimeSeconds: 3600,
        uptimeFormatted: "0d 1h 0m"
      }),
      formatServerCompact: () => "CPU 4c (0.31) | RAM 2/8GB | Disco 30% | Up 0d 1h 0m"
    },
    pm2: {
      getPm2Processes: async () => ({
        count: 1,
        processes: [{ name: "telegram-admin", pmId: 6, status: "online", cpu: 0.5, memoryBytes: 50e6, memoryMb: 47.7, restarts: 0 }]
      }),
      formatPm2Compact: () => "PM2 1/1 online | telegram-admin:online(47.7MB)"
    },
    logs: require("../services/logsService"),
    ec2: {
      INSTANCE_ID: "i-050ba223a7a545362",
      INSTANCE_NAME: "odoo-prod-server",
      REGION: "us-east-1",
      isEc2RebootInProgress: () => false,
      getEc2Status: async () => ({
        instanceName: "odoo-prod-server",
        instanceId: "i-050ba223a7a545362",
        region: "us-east-1",
        state: "running"
      }),
      formatEc2StatusCompact: (d) => `EC2 ${d.instanceName}: ${d.state}`,
      rebootEc2: async () => {
        calls.ec2Reboot += 1;
        return {
          instanceName: "odoo-prod-server",
          instanceId: "i-050ba223a7a545362",
          region: "us-east-1",
          status: "reboot_requested"
        };
      }
    },
    deploy: {
      isDeployInProgress: () => false,
      runDeploy: async () => {
        calls.deploy += 1;
        return { app: "telegram-admin", status: "completed", sanitizedOutput: "OK" };
      }
    },
    odoo: {
      CONTAINER_NAME: "odoo-app-prod",
      INSTANCE_NAME: "odoo-prod-server",
      isOdooRestartInProgress: () => false,
      restartOdoo: async () => {
        calls.odooRestart += 1;
        return {
          commandId: "ssm-999",
          container: "odoo-app-prod",
          instance: "odoo-prod-server",
          status: "Success",
          healthy: true
        };
      }
    },
    cita: {
      validateCitaInput: require("../services/citaService").validateCitaInput,
      updateCitaState: async ({ appointmentId, state }) => {
        calls.cita.push({ appointmentId, state });
        return {
          ok: true,
          message: "Estado actualizado correctamente.",
          appointmentId,
          previousState: "pending",
          newState: state
        };
      }
    },
    odooDatabase: {
      DEFAULT_READ_PARAM: "database.expiration_date",
      validateRealIsoDate: require("../services/odooDatabaseService").validateRealIsoDate,
      resolveAuthorizedWatchTestParam: require("../services/odooDatabaseService").resolveAuthorizedWatchTestParam,
      getOdooDateParameter: async () => ({
        found: true,
        database: "finmedica1",
        key: "database.expiration_date",
        value: "2027-01-01"
      }),
      formatOdooDateCompact: (d) => `Odoo DB ${d.key}: ${d.value}`,
      updateOdooDateParameter: async ({ date, parameterKey, allowLicenseKeys }) => {
        if (!allowLicenseKeys && parameterKey === "database.expiration_date") {
          throw new AppError("Prohibido", { code: "FORBIDDEN_PARAMETER", httpStatus: 403 });
        }
        calls.odooDbWrite.push({ date, parameterKey });
        return { updated: true, key: parameterKey, value: date };
      }
    }
  };

  // Override logs.getAppLogs to avoid calling real pm2 binary while testing real validation + sanitization
  const realLogs = require("../services/logsService");
  services.logs = {
    ...realLogs,
    getAppLogs: (opts) => realLogs.getAppLogs(opts, {
      execFileAsync: async () => ({
        stdout: "Info line\nAuthorization: Bearer topsecret999999999999\nODOO_PASSWORD=LeakMeNot\n",
        stderr: ""
      })
    })
  };

  return services;
}

async function waitForOperation(baseUrl, token, operationId) {
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`${baseUrl}/api/v1/operations/${operationId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const body = await res.json();
    if (body.data && body.data.status !== "running") {
      return { status: res.status, body };
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timeout esperando operación asíncrona");
}

test("Integración HTTP: health, auth, permisos, lectura, sanitización y errores", async (t) => {
  let fakeNow = Date.parse("2026-12-14T20:00:00Z");
  const auditEntries = [];
  const auditLogger = createAuditLogger({ sink: (e) => auditEntries.push(e) });
  const services = buildMockServices();

  const authService = createWatchAuthService({
    staticReadToken: STATIC_READ_TOKEN,
    nowFn: () => fakeNow
  });

  const { app } = createWatchApiApp({
    authService,
    auditLogger,
    services,
    nowFn: () => fakeNow,
    confirmationNotifier: async () => {}
  });

  const handle = await startWatchApiServer(app, { host: "127.0.0.1", port: 0 });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // 1. /health sin detalles internos y con cabeceras de seguridad
  const healthRes = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(healthRes.headers.get("x-powered-by"), null);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.deepEqual(healthJson.data, { status: "ok" });
  assert.ok(healthJson.requestId);

  // 2. Sin token -> 401
  const noAuthRes = await fetch(`${baseUrl}/api/v1/server`);
  assert.equal(noAuthRes.status, 401);
  const noAuthJson = await noAuthRes.json();
  assert.equal(noAuthJson.ok, false);
  assert.equal(noAuthJson.error.code, "UNAUTHORIZED");

  // 3. Token inválido -> 401
  const badAuthRes = await fetch(`${baseUrl}/api/v1/server`, {
    headers: { Authorization: "Bearer invalid-token-value-1234567890" }
  });
  assert.equal(badAuthRes.status, 401);

  // 4. Token estático de solo lectura: todos los GET funcionan
  for (const path of ["/api/v1/server", "/api/v1/pm2", "/api/v1/ec2/status", "/api/v1/odoo/db/fecha"]) {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${STATIC_READ_TOKEN}` }
    });
    assert.equal(res.status, 200, `Falló ${path}`);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(typeof body.message === "string" && body.message.length > 0);
  }

  // 5. /logs sanitiza secretos y valida rango de lines
  const logsRes = await fetch(`${baseUrl}/api/v1/logs?lines=10`, {
    headers: { Authorization: `Bearer ${STATIC_READ_TOKEN}` }
  });
  assert.equal(logsRes.status, 200);
  const logsBody = await logsRes.json();
  const joinedLogs = logsBody.data.lines.join("\n");
  assert.doesNotMatch(joinedLogs, /topsecret999999999999/);
  assert.doesNotMatch(joinedLogs, /LeakMeNot/);
  assert.match(joinedLogs, /\[REDACTED\]/);

  const badLogsRes = await fetch(`${baseUrl}/api/v1/logs?lines=500`, {
    headers: { Authorization: `Bearer ${STATIC_READ_TOKEN}` }
  });
  assert.equal(badLogsRes.status, 400);

  // 6. Token de solo lectura rechazado en TODAS las rutas de escritura (403)
  for (const [path, payload] of [
    ["/api/v1/deploy", {}],
    ["/api/v1/ec2/restart", {}],
    ["/api/v1/odoo/restart", {}],
    ["/api/v1/cita", { appointmentId: 21527, state: "cancelled" }],
    ["/api/v1/odoo/db/fecha", { date: "2026-12-31" }],
    ["/api/v1/confirm", { operationId: "x", code: "123456" }]
  ]) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${STATIC_READ_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
    assert.equal(res.status, 403, `Esperaba 403 en ${path}`);
  }

  // 7. JSON malformado -> 400 sin stack trace
  const badJsonRes = await fetch(`${baseUrl}/api/v1/cita`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STATIC_READ_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: "{invalid-json"
  });
  assert.equal(badJsonRes.status, 400);
  const badJsonBody = await badJsonRes.json();
  assert.equal(badJsonBody.error.code, "INVALID_JSON");
  assert.equal(JSON.stringify(badJsonBody).includes("at "), false);

  // 8. Fallo de dependencia externa (AWS) -> 503 sin stack trace
  services.ec2.getEc2Status = async () => {
    throw new AppError("No se pudo consultar la instancia EC2.", {
      code: "AWS_EC2_ERROR",
      httpStatus: 503
    });
  };
  const awsFailRes = await fetch(`${baseUrl}/api/v1/ec2/status`, {
    headers: { Authorization: `Bearer ${STATIC_READ_TOKEN}` }
  });
  assert.equal(awsFailRes.status, 503);
  const awsFailBody = await awsFailRes.json();
  assert.equal(awsFailBody.error.code, "AWS_EC2_ERROR");

  // 9. Auditoría registrada sin tokens
  assert.ok(auditEntries.length > 0);
  assert.equal(JSON.stringify(auditEntries).includes(STATIC_READ_TOKEN), false);
});

test("Integración HTTP: emparejamiento, escrituras 2FA Telegram, expiración, concurrencia, idempotencia y revocación", async (t) => {
  let fakeNow = Date.parse("2026-12-14T20:00:00Z");
  const telegramMessages = [];
  const services = buildMockServices();

  const authService = createWatchAuthService({
    defaultTokenTtlSeconds: 3600,
    nowFn: () => fakeNow
  });

  const confirmationService = createConfirmationService({
    confirmationTtlSeconds: 120,
    maxAttempts: 3,
    nowFn: () => fakeNow
  });

  const { app } = createWatchApiApp({
    authService,
    confirmationService,
    services,
    allowOdooDbWrite: false,
    nowFn: () => fakeNow,
    confirmationNotifier: async (msg) => {
      telegramMessages.push(msg);
    }
  });

  const handle = await startWatchApiServer(app, { host: "127.0.0.1", port: 0 });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // 1. Emparejamiento dinámico para dos dispositivos (watch1 con escritura, watch2 distinto)
  const pair1 = authService.createPairing({
    deviceName: "GT5-Principal",
    scopes: [...READ_SCOPES, ...WRITE_SCOPES]
  });
  const pairRes1 = await fetch(`${baseUrl}/api/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode: pair1.code, deviceName: "GT5-Principal" })
  });
  assert.equal(pairRes1.status, 200);
  const token1 = (await pairRes1.json()).data.accessToken;

  // Reutilización del código de emparejamiento falla
  const reusePair = await fetch(`${baseUrl}/api/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode: pair1.code })
  });
  assert.equal(reusePair.status, 401);

  const pair2 = authService.createPairing({
    deviceName: "GT5-Secundario",
    scopes: [...READ_SCOPES, ...WRITE_SCOPES]
  });
  const token2 = (await (await fetch(`${baseUrl}/api/v1/auth/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode: pair2.code })
  })).json()).data.accessToken;

  // 2. POST /odoo/db/fecha deshabilitado por defecto (403 OPERATION_DISABLED)
  const dbWriteDisabled = await fetch(`${baseUrl}/api/v1/odoo/db/fecha`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token1}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ date: "2026-12-31" })
  });
  assert.equal(dbWriteDisabled.status, 403);
  assert.equal((await dbWriteDisabled.json()).error.code, "OPERATION_DISABLED");

  // 3. POST /cita con Idempotency-Key: código SOLO por Telegram, nunca en HTTP
  const citaReq1 = await fetch(`${baseUrl}/api/v1/cita`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token1}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "cita-idem-key-0001"
    },
    body: JSON.stringify({ appointmentId: 21527, state: "cancelled" })
  });
  assert.equal(citaReq1.status, 202);
  const citaBody1 = await citaReq1.json();
  assert.equal(citaBody1.data.status, "pending_confirmation");
  assert.equal(citaBody1.data.expiresIn, 120);
  assert.equal("code" in citaBody1.data, false);
  assert.equal(telegramMessages.length, 1);
  const sentCode1 = telegramMessages[0].code;
  assert.match(sentCode1, /^\d{6}$/);

  // Reenvío idempotente devuelve el mismo operationId sin enviar otro mensaje Telegram
  const citaReqReplay = await fetch(`${baseUrl}/api/v1/cita`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token1}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "cita-idem-key-0001"
    },
    body: JSON.stringify({ appointmentId: 21527, state: "cancelled" })
  });
  assert.equal(citaReqReplay.status, 202);
  assert.equal((await citaReqReplay.json()).data.operationId, citaBody1.data.operationId);
  assert.equal(telegramMessages.length, 1);

  // Misma Idempotency-Key con argumentos distintos -> 409 IDEMPOTENCY_CONFLICT
  const citaConflict = await fetch(`${baseUrl}/api/v1/cita`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token1}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "cita-idem-key-0001"
    },
    body: JSON.stringify({ appointmentId: 21527, state: "pending" })
  });
  assert.equal(citaConflict.status, 409);
  assert.equal((await citaConflict.json()).error.code, "IDEMPOTENCY_CONFLICT");

  // 4. Otra identidad (token2) NO puede confirmar ni consultar la operación de token1 -> 404
  const crossConfirm = await fetch(`${baseUrl}/api/v1/confirm`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token2}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ operationId: citaBody1.data.operationId, code: sentCode1 })
  });
  assert.equal(crossConfirm.status, 404);

  const crossPoll = await fetch(`${baseUrl}/api/v1/operations/${citaBody1.data.operationId}`, {
    headers: { Authorization: `Bearer ${token2}` }
  });
  assert.equal(crossPoll.status, 404);

  // 5. Consumo atómico concurrente: 2 confirmaciones simultáneas -> solo UNA ejecuta
  const [c1, c2] = await Promise.all([
    fetch(`${baseUrl}/api/v1/confirm`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token1}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ operationId: citaBody1.data.operationId, code: sentCode1 })
    }),
    fetch(`${baseUrl}/api/v1/confirm`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token1}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ operationId: citaBody1.data.operationId, code: sentCode1 })
    })
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.deepEqual(statuses, [202, 409]);

  const opFinal = await waitForOperation(baseUrl, token1, citaBody1.data.operationId);
  assert.equal(opFinal.status, 200);
  assert.equal(opFinal.body.data.status, "succeeded");
  assert.equal(services.calls.cita.length, 1);

  // 6. Expiración de confirmación (>120s) -> 409 CONFIRMATION_EXPIRED
  const ec2Req = await fetch(`${baseUrl}/api/v1/ec2/restart`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token1}` }
  });
  const ec2OpId = (await ec2Req.json()).data.operationId;
  const ec2Code = telegramMessages[telegramMessages.length - 1].code;

  fakeNow += 121_000;
  const expiredConfirm = await fetch(`${baseUrl}/api/v1/confirm`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token1}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ operationId: ec2OpId, code: ec2Code })
  });
  assert.equal(expiredConfirm.status, 409);
  assert.equal((await expiredConfirm.json()).error.code, "CONFIRMATION_EXPIRED");
  assert.equal(services.calls.ec2Reboot, 0);

  // 7. Límite de intentos (3 fallos -> 403 CONFIRMATION_MAX_ATTEMPTS)
  const deployReq = await fetch(`${baseUrl}/api/v1/deploy`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token1}` }
  });
  const deployOpId = (await deployReq.json()).data.operationId;

  for (let i = 0; i < 2; i++) {
    const wrongRes = await fetch(`${baseUrl}/api/v1/confirm`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token1}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ operationId: deployOpId, code: "000000" })
    });
    assert.equal(wrongRes.status, 400);
  }
  const thirdWrong = await fetch(`${baseUrl}/api/v1/confirm`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token1}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ operationId: deployOpId, code: "000000" })
  });
  assert.equal(thirdWrong.status, 403);
  assert.equal((await thirdWrong.json()).error.code, "CONFIRMATION_MAX_ATTEMPTS");

  // 8. Revocación inmediata del token
  const revokeRes = await fetch(`${baseUrl}/api/v1/auth/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token1}` }
  });
  assert.equal(revokeRes.status, 200);

  const afterRevoke = await fetch(`${baseUrl}/api/v1/server`, {
    headers: { Authorization: `Bearer ${token1}` }
  });
  assert.equal(afterRevoke.status, 401);
});

test("Integración HTTP: sin canal Telegram las escrituras devuelven 503 y rate limit devuelve 429", async (t) => {
  const services = buildMockServices();
  const authService = createWatchAuthService({ staticReadToken: "", tokensJson: "" });
  const pair = authService.createPairing({
    scopes: [...READ_SCOPES, ...WRITE_SCOPES]
  });
  const token = authService.exchangePairingCode({ pairingCode: pair.code }).accessToken;

  const { app } = createWatchApiApp({
    authService,
    services,
    confirmationNotifier: null,
    rateLimitIdentityMax: 3,
    rateLimitIpMax: 10
  });

  const handle = await startWatchApiServer(app, { host: "127.0.0.1", port: 0 });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // Sin notificador Telegram -> 503 WRITE_CHANNEL_UNAVAILABLE
  const writeNoChannel = await fetch(`${baseUrl}/api/v1/deploy`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal(writeNoChannel.status, 503);
  assert.equal((await writeNoChannel.json()).error.code, "WRITE_CHANNEL_UNAVAILABLE");

  // Rate limiting por identidad (max 3 en ventana; ya hicimos 1 arriba)
  await fetch(`${baseUrl}/api/v1/server`, { headers: { Authorization: `Bearer ${token}` } });
  await fetch(`${baseUrl}/api/v1/server`, { headers: { Authorization: `Bearer ${token}` } });
  const limited = await fetch(`${baseUrl}/api/v1/server`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  assert.equal((await limited.json()).error.code, "RATE_LIMITED");
});

test("Integración HTTP: POST /odoo/db/fecha habilitado solo actualiza parámetro de prueba autorizado", async (t) => {
  const telegramMessages = [];
  const services = buildMockServices();
  const authService = createWatchAuthService({ staticReadToken: "", tokensJson: "" });
  const pair = authService.createPairing({ scopes: [...READ_SCOPES, ...WRITE_SCOPES] });
  const token = authService.exchangePairingCode({ pairingCode: pair.code }).accessToken;

  const { app } = createWatchApiApp({
    authService,
    services,
    allowOdooDbWrite: true,
    env: { WATCH_API_ODOO_TEST_PARAM: "mi_erp.fecha_prueba" },
    confirmationNotifier: async (msg) => telegramMessages.push(msg)
  });

  const handle = await startWatchApiServer(app, { host: "127.0.0.1", port: 0 });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  const reqRes = await fetch(`${baseUrl}/api/v1/odoo/db/fecha`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ date: "2026-12-31" })
  });
  assert.equal(reqRes.status, 202);
  const opId = (await reqRes.json()).data.operationId;
  const code = telegramMessages[0].code;

  const confRes = await fetch(`${baseUrl}/api/v1/confirm`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ operationId: opId, code })
  });
  assert.equal(confRes.status, 202);

  const finalOp = await waitForOperation(baseUrl, token, opId);
  assert.equal(finalOp.body.data.status, "succeeded");
  assert.deepEqual(services.calls.odooDbWrite, [
    { date: "2026-12-31", parameterKey: "mi_erp.fecha_prueba" }
  ]);
});

test("Integración HTTP: endpoints directos (/api/v1/direct/*) sin confirmación, con WATCH_API_WRITE_TOKEN", async (t) => {
  const WRITE_TOKEN = "fedcba9876543210fedcba9876543210fedcba9876543210";
  const services = buildMockServices();

  services.odoo.restartOdoo = async ({ onCommandSent }) => {
    services.calls.odooRestart += 1;
    if (typeof onCommandSent === "function") {
      onCommandSent("ssm-direct-123");
    }
    return {
      commandId: "ssm-direct-123",
      container: "odoo-app-prod",
      instance: "odoo-prod-server",
      status: "Success",
      healthy: true
    };
  };

  const authService = createWatchAuthService({
    staticReadToken: STATIC_READ_TOKEN,
    staticWriteToken: WRITE_TOKEN,
    tokensJson: ""
  });

  const { app } = createWatchApiApp({
    authService,
    services,
    allowOdooDbWrite: true,
    env: { WATCH_API_ODOO_TEST_PARAM: "mi_erp.fecha_prueba" },
    confirmationNotifier: null // Los endpoints directos no dependen de confirmación 2FA
  });

  const handle = await startWatchApiServer(app, { host: "127.0.0.1", port: 0 });
  t.after(() => handle.close());
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  // 1. Token de solo lectura -> 403 en todos los endpoints directos
  for (const [path, body] of [
    ["/api/v1/direct/ec2/restart", {}],
    ["/api/v1/direct/odoo/restart", {}],
    ["/api/v1/direct/deploy", {}],
    ["/api/v1/direct/cita", { appointmentId: 21527, state: "cancelled" }],
    ["/api/v1/direct/odoo/db/fecha", { date: "2026-12-31" }]
  ]) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${STATIC_READ_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 403, `Esperaba 403 en ${path} con token read-only`);
  }

  // 2. POST /direct/ec2/restart ejecuta directamente sin pedir código
  const ec2Res = await fetch(`${baseUrl}/api/v1/direct/ec2/restart`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WRITE_TOKEN}` }
  });
  assert.equal(ec2Res.status, 200);
  const ec2Body = await ec2Res.json();
  assert.equal(ec2Body.ok, true);
  assert.equal(ec2Body.data.status, "reboot_requested");
  assert.equal(services.calls.ec2Reboot, 1);

  // 3. POST /direct/odoo/restart envía SSM directo y permite consultar estado en /operations/:id
  const odooRes = await fetch(`${baseUrl}/api/v1/direct/odoo/restart`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WRITE_TOKEN}` }
  });
  assert.equal(odooRes.status, 202);
  const odooBody = await odooRes.json();
  assert.equal(odooBody.data.commandId, "ssm-direct-123");
  const odooFinal = await waitForOperation(baseUrl, WRITE_TOKEN, odooBody.data.operationId);
  assert.equal(odooFinal.body.data.status, "succeeded");
  assert.equal(services.calls.odooRestart, 1);

  // 4. POST /direct/deploy inicia despliegue directo y se rastrea en /operations/:id
  const deployRes = await fetch(`${baseUrl}/api/v1/direct/deploy`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WRITE_TOKEN}` }
  });
  assert.equal(deployRes.status, 202);
  const deployBody = await deployRes.json();
  const deployFinal = await waitForOperation(baseUrl, WRITE_TOKEN, deployBody.data.operationId);
  assert.equal(deployFinal.body.data.status, "succeeded");
  assert.equal(services.calls.deploy, 1);

  // 5. POST /direct/cita valida entrada y ejecuta directamente sin exponer datos clínicos
  const badCita = await fetch(`${baseUrl}/api/v1/direct/cita`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WRITE_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ appointmentId: 21527, state: "estado_invalido" })
  });
  assert.equal(badCita.status, 400);

  const citaRes = await fetch(`${baseUrl}/api/v1/direct/cita`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WRITE_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ appointmentId: 21527, state: "cancelled" })
  });
  assert.equal(citaRes.status, 200);
  const citaBody = await citaRes.json();
  assert.equal(citaBody.data.appointmentId, 21527);
  assert.equal(citaBody.data.newState, "cancelled");
  assert.equal("paciente" in citaBody.data, false);
  assert.equal(services.calls.cita.length, 1);

  // 6. POST /direct/odoo/db/fecha valida fecha real y actualiza solo parámetro de prueba
  const badDate = await fetch(`${baseUrl}/api/v1/direct/odoo/db/fecha`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WRITE_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ date: "2026-02-30" })
  });
  assert.equal(badDate.status, 400);

  const dbRes = await fetch(`${baseUrl}/api/v1/direct/odoo/db/fecha`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WRITE_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ date: "2026-12-31" })
  });
  assert.equal(dbRes.status, 200);
  const dbBody = await dbRes.json();
  assert.equal(dbBody.data.key, "mi_erp.fecha_prueba");
  assert.equal(dbBody.data.value, "2026-12-31");
  assert.deepEqual(services.calls.odooDbWrite, [
    { date: "2026-12-31", parameterKey: "mi_erp.fecha_prueba" }
  ]);
});

test("Runtime combinado: no inicia segundo polling en pruebas y cierra servidor HTTP ordenadamente", async () => {
  const runtime = createRuntime({
    token: "123456:fake-telegram-token",
    userId: "999999",
    enablePolling: false,
    env: {
      WATCH_API_ENABLED: "true",
      WATCH_API_HOST: "127.0.0.1",
      WATCH_API_PORT: "0",
      WATCH_API_READ_TOKEN: STATIC_READ_TOKEN
    },
    services: buildMockServices()
  });

  const { httpHandle } = await runtime.start();
  assert.equal(runtime.isPollingStarted(), false);
  assert.ok(httpHandle.port > 0);

  const res = await fetch(`http://127.0.0.1:${httpHandle.port}/api/v1/health`);
  assert.equal(res.status, 200);

  await runtime.stop();

  await assert.rejects(() =>
    fetch(`http://127.0.0.1:${httpHandle.port}/api/v1/health`)
  );
});
