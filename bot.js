require("dotenv").config();

const { Bot } = require("node-telegram-bot-api");

const serverCommand = require("./commands/server");
const pm2Command = require("./commands/pm2");
const logsCommand = require("./commands/logs");
const deployCommand = require("./commands/deploy");
const {
  citaCommand,
  confirmarCita
} = require("./commands/cita");
const {
  ec2Status,
  ec2Restart,
  ec2Confirmar
} = require("./commands/ec2");
const { registerOdooCommands } = require("./commands/odoo");
const {
  consultarFechaOdoo,
  solicitarUpdate,
  confirmarUpdate
} = require("./commands/odooDatabase");
const { registerWatchCommands } = require("./commands/watch");
const { defaultAuditLogger } = require("./services/auditService");
const { createWatchAuthService } = require("./services/watchAuthService");
const { createWatchApiApp } = require("./api/app");
const { startWatchApiServer } = require("./api/server");

function createTelegramBot({
  token = process.env.TELEGRAM_TOKEN,
  userId = process.env.TELEGRAM_USER_ID,
  authService = null,
  auditLogger = defaultAuditLogger
} = {}) {
  const USER_ID = String(userId || "");

  if (!token || !USER_ID) {
    throw new Error("Faltan variables de entorno");
  }

  const bot = new Bot(token);

  // Seguridad: solo tu usuario y chat privado
  bot.use(async (ctx, next) => {
    if (
      String(ctx.from?.id) !== USER_ID ||
      ctx.chat?.type !== "private"
    ) {
      return;
    }

    await next();
  });

  bot.command("start", async (ctx) => {
    await ctx.reply(
      "🤖 ADMINISTRADOR VPS\n\n" +

      "🖥 SERVIDOR\n" +
      "/server - Estado del servidor\n" +
      "/pm2 - Consultar procesos PM2\n" +
      "/logs - Ver logs de la aplicación\n" +
      "/deploy - Actualizar aplicación\n\n" +

      "📅 CITAS\n" +
      "/cita [ID] [ESTADO] - Cambiar estado de cita\n" +
      "/confirmarcita TOKEN - Confirmar cambio de cita\n\n" +

      "☁️ AWS EC2\n" +
      "/ec2_status - Consultar estado de EC2\n" +
      "/ec2_restart - Solicitar reinicio de EC2\n" +
      "/ec2_confirmar CODIGO - Confirmar reinicio EC2\n\n" +

      "🐳 ODOO\n" +
      "/odoo_restart - Reiniciar contenedor Docker Odoo\n" +
      "/odoo_confirmar CODIGO - Confirmar reinicio Odoo\n" +
      "🗄 /odoo_db_fecha - Consultar parámetro de BD Odoo\n" +
      "/odoo_update_fecha AAAA-MM-DD - Actualizar parámetro de BD Odoo\n\n" +

      "⌚ SMARTWATCH API\n" +
      "/watch_pair [read|write] [nombre] - Generar código de emparejamiento\n" +
      "/watch_devices - Ver sesiones activas\n" +
      "/watch_revoke [ID|all] - Revocar acceso del reloj\n\n" +

      "📋 /help - Ver todos los comandos"
    );
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(
      "📋 COMANDOS DISPONIBLES\n\n" +

      "🖥 ADMINISTRACIÓN DEL SERVIDOR\n\n" +
      "🖥 /server\n" +
      "Consultar CPU, RAM y disco del servidor.\n\n" +

      "📦 /pm2\n" +
      "Consultar procesos administrados por PM2.\n\n" +

      "📄 /logs\n" +
      "Consultar logs de la aplicación.\n\n" +

      "🚀 /deploy\n" +
      "Actualizar y desplegar la aplicación.\n\n" +

      "📅 ADMINISTRACIÓN DE CITAS\n\n" +
      "📝 /cita [ID] [ESTADO]\n" +
      "Solicitar cambio de estado de una cita.\n\n" +

      "🔐 /confirmarcita TOKEN\n" +
      "Confirmar el cambio de estado.\n\n" +

      "☁️ ADMINISTRACIÓN AWS EC2\n\n" +
      "🔎 /ec2_status\n" +
      "Consultar el estado de la instancia EC2.\n\n" +

      "🔄 /ec2_restart\n" +
      "Solicitar reinicio completo de la instancia EC2.\n\n" +

      "🔐 /ec2_confirmar CODIGO\n" +
      "Confirmar el reinicio de la instancia EC2.\n\n" +

      "🐳 ADMINISTRACIÓN ODOO\n\n" +
      "♻️ /odoo_restart\n" +
      "Solicitar reinicio del contenedor odoo-app-prod.\n\n" +

      "🔐 /odoo_confirmar CODIGO\n" +
      "Confirmar reinicio del contenedor Odoo.\n" +
      "🗄 /odoo_db_fecha - Consultar parámetro de BD Odoo\n" +
      "/odoo_update_fecha AAAA-MM-DD - Actualizar parámetro de BD Odoo\n\n" +

      "⌚ SMARTWATCH API\n" +
      "/watch_pair [read|write] [nombre]\n" +
      "/watch_devices\n" +
      "/watch_revoke [ID|all]\n\n" +

      "⚠️ Los reinicios requieren confirmación."
    );
  });

  bot.command("server", serverCommand);
  bot.command("pm2", pm2Command);
  bot.command("logs", logsCommand);
  bot.command("deploy", deployCommand);
  bot.command("cita", citaCommand);
  bot.command("confirmarcita", confirmarCita);
  bot.command("ec2_status", ec2Status);
  bot.command("ec2_restart", ec2Restart);
  bot.command("ec2_confirmar", ec2Confirmar);
  registerOdooCommands(bot);
  bot.command("odoo_db_fecha", consultarFechaOdoo);
  bot.command("odoo_update_fecha", solicitarUpdate);
  bot.command("odoo_update_confirmar", confirmarUpdate);

  if (authService) {
    registerWatchCommands(bot, authService, auditLogger);
  }

  bot.catch((error) => {
    console.error("Error del bot:", error);
  });

  return bot;
}

function createRuntime(options = {}) {
  const env = options.env || process.env;
  const auditLogger = options.auditLogger || defaultAuditLogger;
  const authService = options.authService || createWatchAuthService({
    staticReadToken: env.WATCH_API_READ_TOKEN,
    staticWriteToken: env.WATCH_API_WRITE_TOKEN,
    tokensJson: env.WATCH_API_TOKENS_JSON,
    defaultTokenTtlSeconds: Number(env.WATCH_API_TOKEN_TTL_SECONDS || 86400)
  });

  const bot = createTelegramBot({
    token: options.token || env.TELEGRAM_TOKEN,
    userId: options.userId || env.TELEGRAM_USER_ID,
    authService,
    auditLogger
  });

  const targetChatId = env.TELEGRAM_CHAT_ID || env.TELEGRAM_USER_ID;

  // Segundo canal independiente por Telegram para códigos de confirmación HTTP
  const confirmationNotifier = targetChatId
    ? async ({ operationId, operation, summary, code, expiresIn }) => {
        await bot.api.sendMessage({
          chat_id: targetChatId,
          text:
            "🔐 CONFIRMACIÓN SMARTWATCH API\n\n" +
            `Operación: ${operation}\n` +
            `Detalle: ${summary}\n` +
            `ID: ${operationId}\n\n` +
            `Código único: ${code}\n` +
            `⏱ Caduca en ${expiresIn} segundos.\n\n` +
            "Si no solicitaste esta acción, ignora este mensaje y revoca la sesión con /watch_revoke all."
        });
      }
    : null;

  const watchApiEnabled = String(env.WATCH_API_ENABLED || "true").toLowerCase() !== "false";

  const watchApi = watchApiEnabled
    ? createWatchApiApp({
        env,
        auditLogger,
        authService,
        confirmationNotifier,
        services: options.services
      })
    : null;

  let httpHandle = null;
  let pollingStarted = false;

  async function start() {
    if (watchApi && !httpHandle) {
      httpHandle = await startWatchApiServer(watchApi.app, {
        host: env.WATCH_API_HOST || "127.0.0.1",
        port: Number(env.WATCH_API_PORT || 3050)
      });
      console.log(`⌚ Watch API escuchando en http://${httpHandle.host}:${httpHandle.port}/api/v1`);
    }

    if (!pollingStarted && options.enablePolling !== false) {
      pollingStarted = true;
      console.log("🤖 Bot administrador iniciado");
      bot.startPolling().catch((error) => {
        console.error("Error de polling:", error);
        process.exitCode = 1;
      });
    }

    return { bot, httpHandle };
  }

  async function stop() {
    if (pollingStarted) {
      bot.stop();
      pollingStarted = false;
    }
    if (httpHandle) {
      await httpHandle.close();
      httpHandle = null;
    }
  }

  return {
    bot,
    authService,
    watchApi,
    start,
    stop,
    isPollingStarted: () => pollingStarted
  };
}

if (require.main === module) {
  const runtime = createRuntime();

  runtime.start().catch((error) => {
    console.error("Error al iniciar runtime:", error);
    process.exit(1);
  });

  let shuttingDown = false;
  async function handleShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Recibida señal ${signal}, cerrando servicios ordenadamente...`);
    try {
      await runtime.stop();
      process.exit(0);
    } catch (error) {
      console.error("Error durante cierre ordenado:", error);
      process.exit(1);
    }
  }

  process.on("SIGINT", () => handleShutdown("SIGINT"));
  process.on("SIGTERM", () => handleShutdown("SIGTERM"));
}

module.exports = {
  createTelegramBot,
  createRuntime
};
