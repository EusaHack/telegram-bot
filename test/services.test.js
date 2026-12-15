const test = require("node:test");
const assert = require("node:assert/strict");

const serverService = require("../services/serverService");
const pm2Service = require("../services/pm2Service");
const logsService = require("../services/logsService");
const ec2Service = require("../services/ec2Service");
const deployService = require("../services/deployService");
const odooService = require("../services/odooService");
const citaService = require("../services/citaService");
const odooDatabaseService = require("../services/odooDatabaseService");
const { createAuditLogger } = require("../services/auditService");

test("serverService obtiene métricas reales y formatea Telegram y Watch", async () => {
  const mockOs = {
    hostname: () => "FrontProduction",
    cpus: () => [{}, {}, {}, {}],
    loadavg: () => [0.42, 0.35, 0.2],
    totalmem: () => 8 * 1024 ** 3,
    freemem: () => 3 * 1024 ** 3,
    uptime: () => 90061
  };
  const mockExec = async () => ({
    stdout: "Filesystem Size Used Avail Use% Mounted on\n/dev/nvme0n1p1 50G 20G 30G 40% /\n"
  });

  const data = await serverService.getServerStatus({ os: mockOs, execFileAsync: mockExec });
  assert.equal(data.hostname, "FrontProduction");
  assert.equal(data.cpu.cores, 4);
  assert.equal(data.cpu.loadAverage1m, 0.42);
  assert.equal(data.ram.usedGb, 5);
  assert.equal(data.ram.totalGb, 8);
  assert.equal(data.disk.usePercent, "40%");
  assert.equal(data.uptimeFormatted, "1d 1h 1m");

  const tgText = serverService.formatServerTelegram(data);
  assert.match(tgText, /ESTADO DEL SERVIDOR/);
  assert.match(tgText, /FrontProduction/);
  assert.match(tgText, /40%/);

  const compact = serverService.formatServerCompact(data);
  assert.match(compact, /CPU 4c/);
  assert.match(compact, /Disco 40%/);
});

test("pm2Service parsea procesos y maneja lista vacía y errores", async () => {
  const data = await pm2Service.getPm2Processes({
    execFileAsync: async () => ({
      stdout: JSON.stringify([
        {
          name: "telegram-admin",
          pm_id: 6,
          pm2_env: { status: "online", restart_time: 2 },
          monit: { cpu: 1.5, memory: 64 * 1024 * 1024 }
        }
      ])
    })
  });

  assert.equal(data.count, 1);
  assert.equal(data.processes[0].name, "telegram-admin");
  assert.equal(data.processes[0].memoryMb, 64);
  assert.match(pm2Service.formatPm2Telegram(data), /PROCESOS PM2/);
  assert.match(pm2Service.formatPm2Compact(data), /1\/1 online/);

  await assert.rejects(
    () => pm2Service.getPm2Processes({ execFileAsync: async () => { throw new Error("pm2 fail"); } }),
    (err) => err.code === "PM2_STATUS_ERROR" && err.httpStatus === 503
  );
});

test("logsService acota líneas, valida app permitida y sanitiza secretos", async () => {
  assert.equal(logsService.validateLogLines(undefined), 30);
  assert.equal(logsService.validateLogLines("50"), 50);
  assert.throws(() => logsService.validateLogLines("0"), /VALIDATION_ERROR|entre 1 y 100/);
  assert.throws(() => logsService.validateLogLines("101"), /entre 1 y 100/);
  assert.throws(() => logsService.validateLogLines("abc"), /entre 1 y 100/);

  assert.throws(() => logsService.resolveAllowedApp("../../etc/passwd"), /no permitida/i);

  const dirty = [
    "Authorization: Bearer supersecrettoken1234567890",
    "ODOO_PASSWORD=MyRealPassword123",
    "postgres://admin:S3cr3tPass@db.internal:5432/prod",
    "bot token 123456789:AAH1234567890abcdefghijklmnopqrstuvwxyz",
    "aws key AKIAIOSFODNN7EXAMPLE"
  ].join("\n");

  const sanitized = logsService.sanitizeLogText(dirty);
  assert.doesNotMatch(sanitized, /supersecrettoken1234567890/);
  assert.doesNotMatch(sanitized, /MyRealPassword123/);
  assert.doesNotMatch(sanitized, /S3cr3tPass/);
  assert.doesNotMatch(sanitized, /AAH1234567890/);
  assert.doesNotMatch(sanitized, /AKIAIOSFODNN7EXAMPLE/);
  assert.match(sanitized, /\[REDACTED\]/);
});

test("ec2Service consulta estado, reinicia con bloqueo de concurrencia y maneja errores AWS", async () => {
  ec2Service.resetEc2LockForTests();

  const status = await ec2Service.getEc2Status({
    execFileAsync: async () => ({ stdout: "running\n" })
  });
  assert.equal(status.state, "running");
  assert.equal(status.instanceId, ec2Service.INSTANCE_ID);
  assert.match(ec2Service.formatEc2StatusTelegram(status), /ESTADO EC2/);

  let releaseReboot;
  const slowExec = () => new Promise((resolve) => {
    releaseReboot = () => resolve({ stdout: "" });
  });

  const first = ec2Service.rebootEc2({ execFileAsync: slowExec });
  await assert.rejects(
    () => ec2Service.rebootEc2({ execFileAsync: slowExec }),
    (err) => err.code === "OPERATION_IN_PROGRESS" && err.httpStatus === 409
  );
  releaseReboot();
  const res = await first;
  assert.equal(res.status, "reboot_requested");

  await assert.rejects(
    () => ec2Service.getEc2Status({ execFileAsync: async () => { throw new Error("AWS denied"); } }),
    (err) => err.code === "AWS_EC2_ERROR" && err.httpStatus === 503
  );
});

test("deployService impide ejecuciones concurrentes y sanitiza salida", async () => {
  deployService.resetDeployLockForTests();
  let release;
  const slowExec = () => new Promise((resolve) => {
    release = () => resolve({ stdout: "OK token=secreto1234567890", stderr: "" });
  });

  const p1 = deployService.runDeploy({ execFileAsync: slowExec });
  await assert.rejects(
    () => deployService.runDeploy({ execFileAsync: slowExec }),
    (err) => err.code === "OPERATION_IN_PROGRESS" && err.httpStatus === 409
  );
  release();
  const res = await p1;
  assert.equal(res.status, "completed");
  assert.doesNotMatch(res.sanitizedOutput, /secreto1234567890/);
});

test("odooService ejecuta SSM, reintenta InvocationDoesNotExist y detecta ODOO_HEALTHY", async () => {
  odooService.resetOdooLockForTests();

  let call = 0;
  const mockSsm = {
    async send(cmd) {
      call += 1;
      if (cmd.constructor.name === "SendCommandCommand") {
        return { Command: { CommandId: "cmd-123" } };
      }
      if (call === 2) {
        const err = new Error("Not ready");
        err.name = "InvocationDoesNotExist";
        throw err;
      }
      if (call === 3) {
        return { Status: "InProgress" };
      }
      return { Status: "Success", StandardOutputContent: "restarted\nODOO_HEALTHY\n" };
    }
  };

  let sentId = null;
  const result = await odooService.restartOdoo(
    { onCommandSent: (id) => { sentId = id; } },
    { ssmClient: mockSsm, sleep: async () => {}, maxAttempts: 5, pollIntervalMs: 0 }
  );

  assert.equal(sentId, "cmd-123");
  assert.equal(result.status, "Success");
  assert.equal(result.healthy, true);
});

test("citaService valida estados exactos y omite datos clínicos en su salida", async () => {
  citaService.resetCitaLocksForTests();

  assert.deepEqual(citaService.validateCitaInput(21527, "CANCELLED"), {
    appointmentId: 21527,
    state: "cancelled"
  });
  assert.throws(() => citaService.validateCitaInput(0, "pending"), /ID de cita inválido/);
  assert.throws(() => citaService.validateCitaInput(21527, "done"), /Estado no permitido/);

  const mockExecFile = (_bin, _args, _opts, cb) => {
    cb(
      null,
      JSON.stringify({
        ok: true,
        mensaje: "Estado actualizado correctamente.",
        id_cita: 21527,
        estado_anterior: "pending",
        estado_nuevo: "cancelled",
        paciente: [999, "Juan Perez"],
        doctor: [10, "Dra. Lopez"]
      }),
      ""
    );
  };

  const result = await citaService.updateCitaState(
    { appointmentId: 21527, state: "cancelled" },
    { execFile: mockExecFile }
  );

  assert.equal(result.ok, true);
  assert.equal(result.appointmentId, 21527);
  assert.equal(result.previousState, "pending");
  assert.equal(result.newState, "cancelled");
  assert.equal("paciente" in result, false);
  assert.equal("doctor" in result, false);
});

test("odooDatabaseService valida fechas reales y bloquea controles de licencia por Watch API", async () => {
  assert.equal(odooDatabaseService.validateRealIsoDate("2026-02-28"), "2026-02-28");
  assert.throws(() => odooDatabaseService.validateRealIsoDate("2026-02-30"), /no existe/);
  assert.throws(() => odooDatabaseService.validateRealIsoDate("2026-13-01"), /no existe/);
  assert.throws(() => odooDatabaseService.validateRealIsoDate("2026/01/01"), /Formato requerido/);

  assert.throws(
    () => odooDatabaseService.resolveAuthorizedWatchTestParam({
      WATCH_API_ODOO_TEST_PARAM: "database.expiration_date"
    }),
    (err) => err.code === "FORBIDDEN_PARAMETER" && err.httpStatus === 403
  );

  await assert.rejects(
    () => odooDatabaseService.updateOdooDateParameter({
      date: "2026-12-31",
      parameterKey: "database.expiration_date",
      allowLicenseKeys: false
    }),
    (err) => err.code === "FORBIDDEN_PARAMETER" && err.httpStatus === 403
  );

  const queries = [];
  const mockClient = {
    async connect() {},
    async query(sql, params) {
      queries.push({ sql, params });
      return { rowCount: 1, rows: [{ key: params[1], value: params[0] }] };
    },
    async end() {}
  };

  const updated = await odooDatabaseService.updateOdooDateParameter(
    { date: "2026-12-31", parameterKey: "mi_erp.fecha_prueba", allowLicenseKeys: false },
    { createClient: () => mockClient }
  );
  assert.equal(updated.updated, true);
  assert.equal(updated.key, "mi_erp.fecha_prueba");
  assert.deepEqual(queries[0].params, ["2026-12-31", "mi_erp.fecha_prueba"]);
});

test("auditService redacta secretos y datos clínicos automáticamente", () => {
  const entries = [];
  const audit = createAuditLogger({ sink: (e) => entries.push(e) });
  audit.log({
    requestId: "req-1",
    channel: "watch_http",
    identity: "watch-1",
    operation: "cita:write",
    outcome: "success",
    statusCode: 200,
    durationMs: 42,
    meta: {
      appointmentId: 21527,
      token: "secret-abc",
      code: "123456",
      paciente: "Nombre Sensible"
    }
  });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].meta.token, "[REDACTED]");
  assert.equal(entries[0].meta.code, "[REDACTED]");
  assert.equal(entries[0].meta.paciente, "[REDACTED]");
  assert.equal(entries[0].meta.appointmentId, 21527);
});
