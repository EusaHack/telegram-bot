const { Client } = require("pg");
const fs = require("node:fs");
const path = require("node:path");
const { AppError } = require("./errors");

const DEFAULT_READ_PARAM = "database.expiration_date";
const DEFAULT_SAFE_TEST_PARAM = "mi_erp.fecha_prueba";

// Parámetros de control de licencia de Odoo explícitamente prohibidos
// para mutación desde la Watch API.
const FORBIDDEN_LICENSE_KEYS = new Set([
  "database.expiration_date",
  "database.enterprise_code",
  "database.expiration_reason",
  "database.uuid"
]);

let cachedRdsCa = null;
let cachedRdsCaPath = null;

function loadRdsCa(caPath) {
  const resolvedPath = caPath || process.env.ODOO_DB_CA_PATH || path.join(__dirname, "../certs/rds-global-bundle.pem");
  if (cachedRdsCa && cachedRdsCaPath === resolvedPath) {
    return cachedRdsCa;
  }

  try {
    const pem = fs.readFileSync(resolvedPath, "utf8");
    cachedRdsCa = pem;
    cachedRdsCaPath = resolvedPath;
    return pem;
  } catch (error) {
    throw new AppError("Certificado CA de PostgreSQL RDS no disponible.", {
      code: "DB_TLS_CA_MISSING",
      httpStatus: 503
    });
  }
}

function createPostgresClient(deps = {}) {
  if (typeof deps.createClient === "function") {
    return deps.createClient();
  }

  const ca = deps.ca || loadRdsCa(deps.caPath);

  return new Client({
    host: process.env.ODOO_DB_HOST,
    port: Number(process.env.ODOO_DB_PORT || 5432),
    user: process.env.ODOO_DB_USER,
    password: process.env.ODOO_DB_PASSWORD,
    database: process.env.ODOO_DB_NAME,
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000,
    ssl: {
      ca,
      rejectUnauthorized: true
    }
  });
}

function validateRealIsoDate(dateStr) {
  if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new AppError("Fecha inválida. Formato requerido: AAAA-MM-DD.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }

  const [year, month, day] = dateStr.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  const validCalendarDate =
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day;

  if (!validCalendarDate) {
    throw new AppError("La fecha indicada no existe en el calendario.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }

  return dateStr;
}

function resolveAuthorizedWatchTestParam(env = process.env) {
  const param = String(env.WATCH_API_ODOO_TEST_PARAM || DEFAULT_SAFE_TEST_PARAM).trim();
  if (!param || FORBIDDEN_LICENSE_KEYS.has(param.toLowerCase())) {
    throw new AppError("Parámetro de prueba no autorizado para modificación por API.", {
      code: "FORBIDDEN_PARAMETER",
      httpStatus: 403
    });
  }
  return param;
}

async function getOdooDateParameter({ parameterKey = DEFAULT_READ_PARAM } = {}, deps = {}) {
  const client = createPostgresClient(deps);

  try {
    await client.connect();

    const result = await client.query(
      `SELECT key, value
       FROM ir_config_parameter
       WHERE key = $1`,
      [parameterKey]
    );

    if (!result.rows || result.rows.length === 0) {
      return {
        found: false,
        database: process.env.ODOO_DB_NAME || null,
        key: parameterKey,
        value: null
      };
    }

    return {
      found: true,
      database: process.env.ODOO_DB_NAME || null,
      key: result.rows[0].key,
      value: result.rows[0].value
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error("Error PostgreSQL:", error.message || error);
    throw new AppError("No fue posible consultar PostgreSQL.", {
      code: "ODOO_DB_ERROR",
      httpStatus: 503
    });
  } finally {
    await client.end().catch(() => {});
  }
}

async function updateOdooDateParameter(
  { date, parameterKey, allowLicenseKeys = false },
  deps = {}
) {
  const validatedDate = validateRealIsoDate(date);
  const targetKey = String(parameterKey || "").trim();

  if (!targetKey) {
    throw new AppError("Parámetro destino no especificado.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }

  if (!allowLicenseKeys && FORBIDDEN_LICENSE_KEYS.has(targetKey.toLowerCase())) {
    throw new AppError("No está permitido modificar controles de licencia por esta vía.", {
      code: "FORBIDDEN_PARAMETER",
      httpStatus: 403
    });
  }

  const client = createPostgresClient(deps);

  try {
    await client.connect();

    const result = await client.query(
      `UPDATE ir_config_parameter
       SET value = $1
       WHERE key = $2
       RETURNING key, value`,
      [validatedDate, targetKey]
    );

    if (!result.rowCount || !result.rows || result.rows.length === 0) {
      return {
        updated: false,
        key: targetKey,
        value: null
      };
    }

    return {
      updated: true,
      key: result.rows[0].key,
      value: result.rows[0].value
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error("Error UPDATE PostgreSQL:", error.message || error);
    throw new AppError("Error al actualizar PostgreSQL.", {
      code: "ODOO_DB_UPDATE_ERROR",
      httpStatus: 503
    });
  } finally {
    await client.end().catch(() => {});
  }
}

function formatOdooDateTelegram(data) {
  if (!data.found) {
    return `⚠️ El parámetro ${data.key} no existe.`;
  }

  return (
    "🐘 POSTGRESQL ODOO\n\n" +
    `Base de datos: ${data.database}\n` +
    `Parámetro: ${data.key}\n` +
    `Valor actual: ${data.value}`
  );
}

function formatOdooDateCompact(data) {
  if (!data.found) {
    return `Odoo DB: ${data.key} no encontrado`;
  }
  return `Odoo DB ${data.key}: ${data.value}`;
}

module.exports = {
  DEFAULT_READ_PARAM,
  DEFAULT_SAFE_TEST_PARAM,
  FORBIDDEN_LICENSE_KEYS,
  loadRdsCa,
  createPostgresClient,
  validateRealIsoDate,
  resolveAuthorizedWatchTestParam,
  getOdooDateParameter,
  updateOdooDateParameter,
  formatOdooDateTelegram,
  formatOdooDateCompact
};
