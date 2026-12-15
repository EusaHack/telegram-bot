const {
  READ_SCOPES,
  WRITE_SCOPES
} = require("../services/watchAuthService");

function registerWatchCommands(bot, authService, auditLogger) {
  // /watch_pair [read|write] [nombre_dispositivo]
  bot.command("watch_pair", async (ctx) => {
    const parts = String(ctx.message?.text || "").trim().split(/\s+/);
    const mode = (parts[1] || "read").toLowerCase();
    const deviceName = parts.slice(2).join(" ") || "Huawei Watch GT 5";

    let scopes;
    if (mode === "read") {
      scopes = [...READ_SCOPES];
    } else if (mode === "write") {
      scopes = [...READ_SCOPES, ...WRITE_SCOPES];
    } else {
      return ctx.reply(
        "Uso:\n" +
        "/watch_pair read [nombre]\n" +
        "/watch_pair write [nombre]"
      );
    }

    const pairing = authService.createPairing({
      deviceName,
      scopes,
      ownerId: String(ctx.from?.id || "telegram-owner")
    });

    if (auditLogger) {
      auditLogger.log({
        channel: "telegram",
        identity: String(ctx.from?.id || "unknown"),
        operation: "watch:pair_create",
        outcome: "success",
        statusCode: 200,
        meta: { mode, deviceName: pairing.deviceName, scopes: pairing.scopes }
      });
    }

    await ctx.reply(
      "⌚ EMPAREJAMIENTO SMARTWATCH\n\n" +
      `Dispositivo: ${pairing.deviceName}\n` +
      `Perfil: ${mode === "write" ? "Lectura + Escritura (2FA Telegram)" : "Solo lectura"}\n` +
      `Código único: ${pairing.code}\n\n` +
      `⏱ Caduca en ${pairing.expiresIn} segundos.\n` +
      "Envía este código a POST /api/v1/auth/pair."
    );
  });

  // /watch_devices
  bot.command("watch_devices", async (ctx) => {
    const sessions = authService.listSessions();
    if (!sessions.length) {
      return ctx.reply("⌚ No hay sesiones o tokens de smartwatch registrados.");
    }

    const lines = sessions.map((s) => (
      `• ${s.id} (${s.deviceName})\n` +
      `  Tipo: ${s.type} | Estado: ${s.active ? "activo" : s.revoked ? "revocado" : "expirado"}\n` +
      `  Permisos: ${s.scopes.length}`
    ));

    await ctx.reply("⌚ SESIONES SMARTWATCH\n\n" + lines.join("\n\n"));
  });

  // /watch_revoke <id|all>
  bot.command("watch_revoke", async (ctx) => {
    const target = String(ctx.message?.text || "").trim().split(/\s+/)[1];
    if (!target) {
      return ctx.reply("Uso: /watch_revoke <ID_SESION|all>");
    }

    if (target.toLowerCase() === "all") {
      const count = authService.revokeAllSessions();
      if (auditLogger) {
        auditLogger.log({
          channel: "telegram",
          identity: String(ctx.from?.id || "unknown"),
          operation: "watch:revoke_all",
          outcome: "success",
          statusCode: 200,
          meta: { revokedCount: count }
        });
      }
      return ctx.reply(`🔒 Se revocaron ${count} sesión(es) de smartwatch.`);
    }

    const ok = authService.revokeSession(target);
    if (!ok) {
      return ctx.reply("❌ No se encontró esa sesión.");
    }

    if (auditLogger) {
      auditLogger.log({
        channel: "telegram",
        identity: String(ctx.from?.id || "unknown"),
        operation: "watch:revoke",
        outcome: "success",
        statusCode: 200,
        meta: { targetSession: target }
      });
    }

    return ctx.reply(`🔒 Sesión ${target} revocada correctamente.`);
  });
}

module.exports = {
  registerWatchCommands
};
