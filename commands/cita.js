const crypto = require("crypto");
const {
  ESTADOS_PERMITIDOS,
  updateCitaState
} = require("../services/citaService");

const pendientes = new Map();
const enEjecucion = new Set();

async function citaCommand(ctx) {
  const texto = ctx.message?.text || "";
  const partes = texto.trim().split(/\s+/);

  if (partes.length !== 3) {
    return ctx.reply(
      "Uso correcto:\n/cita 23273 pending"
    );
  }

  const idTexto = partes[1];
  const estado = partes[2].toLowerCase();

  if (!/^[1-9]\d*$/.test(idTexto)) {
    return ctx.reply("❌ ID de cita inválido.");
  }

  const id = Number(idTexto);

  if (!Number.isSafeInteger(id)) {
    return ctx.reply("❌ ID fuera de rango.");
  }

  if (!ESTADOS_PERMITIDOS.has(estado)) {
    return ctx.reply("❌ Estado no permitido.");
  }

  const userId = String(ctx.from.id);

  if (enEjecucion.has(userId)) {
    return ctx.reply("⚠️ Ya tienes una operación en ejecución.");
  }

  const token = crypto.randomBytes(12).toString("hex");

  pendientes.set(userId, {
    token,
    id,
    estado,
    expires: Date.now() + 60000
  });

  await ctx.reply(
    `⚠️ CONFIRMAR CAMBIO DE CITA\n\n` +
    `Cita: ${id}\n` +
    `Nuevo estado: ${estado}\n\n` +
    `Para confirmar, envía:\n` +
    `/confirmarcita ${token}\n\n` +
    `La confirmación vence en 60 segundos.`
  );
}

async function confirmarCita(ctx) {
  const userId = String(ctx.from.id);
  const partes = (ctx.message?.text || "").trim().split(/\s+/);
  const operacion = pendientes.get(userId);

  if (!operacion || partes[1] !== operacion.token) {
    return ctx.reply("❌ Confirmación inválida.");
  }

  pendientes.delete(userId);

  if (Date.now() > operacion.expires) {
    return ctx.reply("⌛ Confirmación expirada.");
  }

  if (enEjecucion.has(userId)) {
    return ctx.reply("⚠️ Operación en ejecución.");
  }

  enEjecucion.add(userId);

  try {
    await ctx.reply(
      `⏳ Actualizando cita ${operacion.id}...`
    );

    const resultado = await updateCitaState({
      appointmentId: operacion.id,
      state: operacion.estado
    });

    if (!resultado.ok) {
      return ctx.reply(`❌ ${resultado.message}`);
    }

    await ctx.reply(
      `✅ ${resultado.message}\n\n` +
      `📋 Cita: ${resultado.appointmentId}\n` +
      `Estado anterior: ${resultado.previousState}\n` +
      `Estado nuevo: ${resultado.newState}`
    );
  } catch (error) {
    console.error(error);
    await ctx.reply(
      "❌ No se pudo completar la operación. " +
      "Consulta el estado de la cita en Odoo antes de reintentar."
    );
  } finally {
    enEjecucion.delete(userId);
  }
}

module.exports = {
  citaCommand,
  confirmarCita
};
