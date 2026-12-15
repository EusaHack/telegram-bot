const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { AppError } = require("./errors");

const defaultExecFileAsync = promisify(execFile);

function formatBytesToGb(bytes) {
  return (bytes / 1024 ** 3).toFixed(2) + " GB";
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
}

function parseDfLine(rawLine) {
  if (!rawLine) {
    return {
      raw: "",
      filesystem: null,
      size: null,
      used: null,
      available: null,
      usePercent: null,
      mount: null
    };
  }

  const parts = rawLine.trim().split(/\s+/);
  return {
    raw: rawLine.trim(),
    filesystem: parts[0] || null,
    size: parts[1] || null,
    used: parts[2] || null,
    available: parts[3] || null,
    usePercent: parts[4] || null,
    mount: parts[5] || null
  };
}

async function getServerStatus(deps = {}) {
  const osMod = deps.os || os;
  const execFileAsync = deps.execFileAsync || defaultExecFileAsync;

  try {
    const totalRam = osMod.totalmem();
    const freeRam = osMod.freemem();
    const usedRam = totalRam - freeRam;

    const { stdout } = await execFileAsync("df", ["-h", "/"], {
      timeout: 5000,
      maxBuffer: 1024 * 1024
    });

    const lines = String(stdout || "").trim().split(/\r?\n/);
    const diskRaw = lines[1] || "";
    const disk = parseDfLine(diskRaw);

    const cpus = osMod.cpus() || [];
    const loadArr = osMod.loadavg() || [0];
    const load1m = Number(loadArr[0] || 0);
    const uptimeSeconds = Number(osMod.uptime() || 0);

    return {
      hostname: osMod.hostname(),
      cpu: {
        cores: cpus.length,
        loadAverage1m: Number(load1m.toFixed(2))
      },
      ram: {
        usedBytes: usedRam,
        freeBytes: freeRam,
        totalBytes: totalRam,
        usedGb: Number((usedRam / 1024 ** 3).toFixed(2)),
        totalGb: Number((totalRam / 1024 ** 3).toFixed(2)),
        usedPercent: totalRam > 0 ? Number(((usedRam / totalRam) * 100).toFixed(1)) : 0
      },
      disk,
      uptimeSeconds: Math.floor(uptimeSeconds),
      uptimeFormatted: formatUptime(uptimeSeconds)
    };
  } catch (error) {
    console.error("Error consultando servidor:", error.message || error);
    throw new AppError("No se pudo consultar el servidor.", {
      code: "SERVER_STATUS_ERROR",
      httpStatus: 503
    });
  }
}

function formatServerTelegram(data) {
  return (
    "🖥 ESTADO DEL SERVIDOR\n\n" +
    `💻 Host: ${data.hostname}\n` +
    `🧠 CPU: ${data.cpu.cores} núcleos\n` +
    `📊 Carga promedio (1 min): ${data.cpu.loadAverage1m.toFixed(2)}\n\n` +
    `💾 RAM usada: ${formatBytesToGb(data.ram.usedBytes)}\n` +
    `💾 RAM total: ${formatBytesToGb(data.ram.totalBytes)}\n\n` +
    `💽 Disco raíz:\n${data.disk.raw}\n\n` +
    `⏱ Uptime: ${data.uptimeFormatted}`
  );
}

function formatServerCompact(data) {
  const diskPct = data.disk.usePercent || "N/A";
  return (
    `CPU ${data.cpu.cores}c (${data.cpu.loadAverage1m.toFixed(2)}) | ` +
    `RAM ${data.ram.usedGb}/${data.ram.totalGb}GB | ` +
    `Disco ${diskPct} | Up ${data.uptimeFormatted}`
  );
}

module.exports = {
  getServerStatus,
  formatServerTelegram,
  formatServerCompact,
  formatBytesToGb,
  formatUptime,
  parseDfLine
};
