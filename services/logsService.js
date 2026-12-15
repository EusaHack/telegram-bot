const { execFile } = require("child_process");
const { promisify } = require("util");
const apps = require("../config/apps");
const { AppError } = require("./errors");

const defaultExecFileAsync = promisify(execFile);

const DEFAULT_LOG_LINES = 30;
const MIN_LOG_LINES = 1;
const MAX_LOG_LINES = 100;
const WATCH_MAX_CHARS = 1800;

const SECRET_PATTERNS = [
  // Authorization headers & Bearer tokens
  { regex: /(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi, replace: "$1[REDACTED]" },
  { regex: /(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, replace: "$1[REDACTED]" },
  // Telegram bot tokens (e.g. 123456789:ABCdef...)
  { regex: /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, replace: "[REDACTED_TELEGRAM_TOKEN]" },
  // AWS access keys
  { regex: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: "[REDACTED_AWS_KEY]" },
  // Database connection URIs with credentials
  { regex: /(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi, replace: "$1[REDACTED]$2" },
  // Generic key=value / JSON secrets
  {
    regex: /(["']?(?:password|passwd|pwd|secret|token|api_?key|access_?token|private_?key|odoo_password|odoo_db_password)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi,
    replace: "$1[REDACTED]"
  },
  // Private key blocks
  { regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: "[REDACTED_PRIVATE_KEY]" }
];

function sanitizeLogText(text) {
  let result = String(text || "");
  for (const rule of SECRET_PATTERNS) {
    result = result.replace(rule.regex, rule.replace);
  }
  return result;
}

function validateLogLines(linesInput) {
  if (linesInput === undefined || linesInput === null || linesInput === "") {
    return DEFAULT_LOG_LINES;
  }

  const parsed = Number(linesInput);
  if (!Number.isInteger(parsed) || parsed < MIN_LOG_LINES || parsed > MAX_LOG_LINES) {
    throw new AppError(
      `El parámetro lines debe ser un entero entre ${MIN_LOG_LINES} y ${MAX_LOG_LINES}.`,
      { code: "VALIDATION_ERROR", httpStatus: 400 }
    );
  }

  return parsed;
}

function resolveAllowedApp(appKey = "api", appsConfig = apps) {
  if (!Object.prototype.hasOwnProperty.call(appsConfig, appKey)) {
    throw new AppError("Aplicación no permitida.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }
  return appsConfig[appKey];
}

async function getAppLogs({ lines = DEFAULT_LOG_LINES, appKey = "api" } = {}, deps = {}) {
  const execFileAsync = deps.execFileAsync || defaultExecFileAsync;
  const appsConfig = deps.apps || apps;

  const boundedLines = validateLogLines(lines);
  const app = resolveAllowedApp(appKey, appsConfig);

  try {
    const { stdout, stderr } = await execFileAsync(
      "pm2",
      [
        "logs",
        app.pm2Name,
        "--lines",
        String(boundedLines),
        "--nostream",
        "--raw"
      ],
      {
        timeout: 10000,
        maxBuffer: 1024 * 1024
      }
    );

    const rawCombined = `${stdout || ""}\n${stderr || ""}`.trim();
    const sanitizedFull = sanitizeLogText(rawCombined);
    const truncatedForWatch = sanitizedFull.length > WATCH_MAX_CHARS;
    const sanitizedWatchText = sanitizedFull
      ? sanitizedFull.slice(-WATCH_MAX_CHARS)
      : "Sin registros recientes";

    const logLines = sanitizedFull
      ? sanitizedWatchText.split(/\r?\n/).slice(-boundedLines)
      : [];

    return {
      app: app.pm2Name,
      requestedLines: boundedLines,
      returnedLines: logLines.length,
      truncated: truncatedForWatch,
      raw: rawCombined,
      sanitizedText: sanitizedWatchText,
      lines: logLines
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error("Error obteniendo logs PM2:", error.message || error);
    throw new AppError("No se pudieron obtener los logs.", {
      code: "LOGS_FETCH_ERROR",
      httpStatus: 503
    });
  }
}

function formatLogsTelegram(data) {
  return (
    `📄 LOGS: ${data.app}\n\n` +
    (data.raw || "Sin registros recientes").slice(-3500)
  );
}

function formatLogsCompact(data) {
  if (!data.lines.length) {
    return `${data.app}: sin logs recientes`;
  }
  const tail = data.lines.slice(-3).join(" | ");
  return `${data.app} (${data.returnedLines}L): ${tail.slice(0, 160)}`;
}

module.exports = {
  DEFAULT_LOG_LINES,
  MIN_LOG_LINES,
  MAX_LOG_LINES,
  sanitizeLogText,
  validateLogLines,
  resolveAllowedApp,
  getAppLogs,
  formatLogsTelegram,
  formatLogsCompact
};
