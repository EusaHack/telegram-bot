const crypto = require("node:crypto");
const {
  CONTAINER_NAME,
  INSTANCE_NAME,
  restartOdoo
} = require("../services/odooService");

const CONFIRMATION_TIMEOUT = 2 * 60 * 1000;

// Códigos pendientes por usuario y chat
const pendingConfirmations = new Map();

function registerOdooCommands(bot) {
  const authorizedUserId = String(process.env.TELEGRAM_USER_ID || "");

  function isAuthorized(ctx) {
    return (
      authorizedUserId &&
      String(ctx.from?.id) === authorizedUserId
    );
  }

  // Solicitar reinicio
  bot.command("odoo_restart", async (ctx) => {
    if (!isAuthorized(ctx)) {
      return ctx.reply("⛔ No autorizado.");
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const key = `${ctx.chat.id}:${ctx.from.id}`;

    pendingConfirmations.set(key, {
      code,
      expiresAt: Date.now() + CONFIRMATION_TIMEOUT
    });

    await ctx.reply(
      "⚠️ REINICIO DE ODOO EN PRODUCCIÓN\n\n" +
      `Contenedor: ${CONTAINER_NAME}\n` +
      `Instancia: ${INSTANCE_NAME}\n\n` +
      `Código: ${code}\n\n` +
      `Para confirmar escribe:\n/odoo_confirmar ${code}\n\n` +
      "⏱️ El código caduca en 2 minutos."
    );
  });

  // Confirmar reinicio
  bot.command("odoo_confirmar", async (ctx) => {
    if (!isAuthorized(ctx)) {
      return ctx.reply("⛔ No autorizado.");
    }

    const key = `${ctx.chat.id}:${ctx.from.id}`;
    const pending = pendingConfirmations.get(key);

    if (!pending) {
      return ctx.reply(
        "No hay reinicios pendientes. Usa /odoo_restart."
      );
    }

    if (Date.now() > pending.expiresAt) {
      pendingConfirmations.delete(key);
      return ctx.reply(
        "⏱️ El código expiró. Usa /odoo_restart nuevamente."
      );
    }

    const receivedCode = String(ctx.message?.text || "")
      .trim()
      .split(/\s+/)[1];

    if (receivedCode !== pending.code) {
      return ctx.reply("❌ Código incorrecto.");
    }

    // Consumir el código antes de cualquier operación asíncrona.
    pendingConfirmations.delete(key);

    await ctx.reply(
      "🔄 Enviando reinicio de Odoo a AWS Systems Manager..."
    );

    try {
      const outcome = await restartOdoo({
        comment: "Reinicio solicitado desde Telegram",
        onCommandSent: async (commandId) => {
          await ctx.reply(
            `✅ Orden enviada a AWS.\nCommandId: ${commandId}\n\nEsperando resultado...`
          );
        }
      });

      if (outcome.status === "Success") {
        return ctx.reply(
          outcome.healthy
            ? "✅ ODOO REINICIADO CORRECTAMENTE\n\n" +
              `Contenedor: ${CONTAINER_NAME}\n` +
              "Estado: HEALTHY\n" +
              `CommandId: ${outcome.commandId}`
            : "⚠️ El documento SSM terminó correctamente, " +
              "pero no se encontró ODOO_HEALTHY.\n" +
              `CommandId: ${outcome.commandId}`
        );
      }

      if (outcome.status === "TimedOut") {
        return ctx.reply(
          "⏱️ No se recibió el resultado dentro de 3 minutos.\n" +
          "El reinicio podría seguir ejecutándose.\n" +
          `CommandId: ${outcome.commandId}`
        );
      }

      return ctx.reply(
        "❌ Error al reiniciar Odoo.\n" +
        `Estado: ${outcome.status}\n` +
        `Error: ${outcome.errorDetail || "Sin detalle"}\n` +
        `CommandId: ${outcome.commandId}`
      );
    } catch (error) {
      if (error && error.code === "OPERATION_IN_PROGRESS") {
        return ctx.reply("⚠️ Ya hay un reinicio de Odoo en proceso.");
      }

      console.error("Error SSM Odoo:", error);

      return ctx.reply(
        "❌ No se pudo completar la operación SSM.\n" +
        `Detalle: ${error.causeMessage || error.message}\n` +
        (error.commandId ? `CommandId: ${error.commandId}` : "")
      );
    }
  });
}

module.exports = { registerOdooCommands };
