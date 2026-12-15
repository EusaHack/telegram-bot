const crypto = require("node:crypto");
const {
  DEFAULT_READ_PARAM,
  getOdooDateParameter,
  updateOdooDateParameter,
  formatOdooDateTelegram,
  validateRealIsoDate
} = require("../services/odooDatabaseService");

async function consultarFechaOdoo(ctx) {
  try {
    await ctx.reply("🔎 Consultando PostgreSQL de Odoo...");

    const data = await getOdooDateParameter({
      parameterKey: DEFAULT_READ_PARAM
    });

    await ctx.reply(formatOdooDateTelegram(data));
  } catch (error) {
    console.error("Error PostgreSQL:", error);

    await ctx.reply(
      "❌ No fue posible consultar PostgreSQL.\n" +
      "Revisa los logs del bot para más detalles."
    );
  }
}

const cambiosPendientes = new Map();

async function solicitarUpdate(ctx) {
  const fecha = (ctx.message?.text || "").trim().split(/\s+/)[1];

  try {
    validateRealIsoDate(fecha);
  } catch {
    return ctx.reply(
      "Uso: /odoo_update_fecha AAAA-MM-DD"
    );
  }

  const codigo = crypto.randomInt(100000, 1000000).toString();
  const clave = `${ctx.chat.id}:${ctx.from.id}`;

  cambiosPendientes.set(clave, {
    codigo,
    fecha,
    expira: Date.now() + 120000
  });

  await ctx.reply(
    "⚠️ CONFIRMAR ACTUALIZACIÓN\n\n" +
    "Base de datos: FarinaActual\n" +
    "Parámetro: mi_erp.fecha_prueba\n" +
    `Nuevo valor: ${fecha}\n\n` +
    `Confirma con:\n/odoo_update_confirmar ${codigo}\n\n` +
    "El código caduca en 2 minutos."
  );
}

async function confirmarUpdate(ctx) {
  const clave = `${ctx.chat.id}:${ctx.from.id}`;
  const pendiente = cambiosPendientes.get(clave);
  const codigo = (ctx.message?.text || "").trim().split(/\s+/)[1];

  if (!pendiente || Date.now() > pendiente.expira) {
    cambiosPendientes.delete(clave);
    return ctx.reply("No hay actualización pendiente o ha expirado.");
  }

  if (codigo !== pendiente.codigo) {
    return ctx.reply("Código incorrecto.");
  }

  cambiosPendientes.delete(clave);

  try {
    // Se mantiene el comportamiento existente de Telegram sin alterarlo sin autorización.
    const resultado = await updateOdooDateParameter({
      date: pendiente.fecha,
      parameterKey: DEFAULT_READ_PARAM,
      allowLicenseKeys: true
    });

    if (!resultado.updated) {
      return ctx.reply(
        "No se encontró el parámetro. No se modificaron registros."
      );
    }

    await ctx.reply(
      "✅ ACTUALIZACIÓN EXITOSA\n\n" +
      `Parámetro: ${resultado.key}\n` +
      `Nuevo valor: ${resultado.value}`
    );
  } catch (error) {
    console.error("Error UPDATE PostgreSQL:", error);
    await ctx.reply("❌ Error al actualizar PostgreSQL.");
  }
}

module.exports = { consultarFechaOdoo, solicitarUpdate, confirmarUpdate };
