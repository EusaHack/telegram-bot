const { execFile } = require("child_process");
const { promisify } = require("util");
const { AppError } = require("./errors");

const defaultExecFileAsync = promisify(execFile);

async function getPm2Processes(deps = {}) {
  const execFileAsync = deps.execFileAsync || defaultExecFileAsync;

  try {
    const { stdout } = await execFileAsync("pm2", ["jlist"], {
      timeout: 10000,
      maxBuffer: 1024 * 1024
    });

    const rawList = JSON.parse(stdout);
    if (!Array.isArray(rawList)) {
      throw new Error("PM2 jlist no devolvió un arreglo");
    }

    const processes = rawList.map((p) => {
      const memoryBytes = Number(p.monit?.memory || 0);
      return {
        name: String(p.name || "desconocido"),
        pmId: typeof p.pm_id === "number" ? p.pm_id : null,
        status: String(p.pm2_env?.status || "desconocido"),
        cpu: Number(p.monit?.cpu ?? 0),
        memoryBytes,
        memoryMb: Number((memoryBytes / 1024 ** 2).toFixed(1)),
        restarts: typeof p.pm2_env?.restart_time === "number" ? p.pm2_env.restart_time : null
      };
    });

    return {
      count: processes.length,
      processes
    };
  } catch (error) {
    console.error("Error consultando PM2:", error.message || error);
    throw new AppError("No se pudieron consultar los procesos PM2.", {
      code: "PM2_STATUS_ERROR",
      httpStatus: 503
    });
  }
}

function formatPm2Telegram(data) {
  if (!data.processes.length) {
    return "No hay procesos registrados en PM2.";
  }

  const lines = data.processes.map((p) => (
    `📦 ${p.name}\n` +
    `Estado: ${p.status}\n` +
    `CPU: ${p.cpu}%\n` +
    `RAM: ${p.memoryMb.toFixed(1)} MB`
  ));

  return "📋 PROCESOS PM2\n\n" + lines.join("\n\n");
}

function formatPm2Compact(data) {
  if (!data.processes.length) {
    return "PM2: sin procesos";
  }

  const online = data.processes.filter((p) => p.status === "online").length;
  const summary = data.processes
    .slice(0, 4)
    .map((p) => `${p.name}:${p.status}(${p.memoryMb}MB)`)
    .join(", ");

  return `PM2 ${online}/${data.count} online | ${summary}`;
}

module.exports = {
  getPm2Processes,
  formatPm2Telegram,
  formatPm2Compact
};
