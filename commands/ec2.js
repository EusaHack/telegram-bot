const crypto = require("crypto");
const {
  INSTANCE_ID,
  REGION,
  INSTANCE_NAME,
  isEc2RebootInProgress,
  getEc2Status,
  rebootEc2,
  formatEc2StatusTelegram
} = require("../services/ec2Service");

const confirmaciones = new Map();

// Consultar estado
async function ec2Status(ctx) {
  try {
    const data = await getEc2Status();
    await ctx.reply(formatEc2StatusTelegram(data));
  } catch (error) {
    console.error("Error EC2 status:", error.message);
    await ctx.reply("❌ No se pudo consultar la instancia.");
  }
}

// Solicitar reinicio
async function ec2Restart(ctx) {
  if (isEc2RebootInProgress()) {
    return ctx.reply("⚠️ Ya hay un reinicio en proceso.");
  }

  const userId = String(ctx.from.id);
  const token = crypto.randomBytes(12).toString("hex");

  confirmaciones.set(userId, {
    token,
    expires: Date.now() + 60000
  });

  await ctx.reply(
    "⚠️ CONFIRMAR REINICIO EC2\n\n" +
    `Servidor: ${INSTANCE_NAME}\n` +
    `ID: ${INSTANCE_ID}\n\n` +
    "Esta acción reiniciará el servidor y " +
    "puede interrumpir Odoo temporalmente.\n\n" +
    "Para confirmar envía:\n" +
    `/ec2_confirmar ${token}\n\n` +
    "⏱ Válido durante 60 segundos."
  );
}

// Confirmar y ejecutar
async function ec2Confirmar(ctx) {
  const userId = String(ctx.from.id);
  const partes = (ctx.message?.text || "")
    .trim().split(/\s+/);

  const pendiente = confirmaciones.get(userId);

  if (!pendiente || partes[1] !== pendiente.token) {
    return ctx.reply("❌ Confirmación inválida.");
  }

  confirmaciones.delete(userId);

  if (Date.now() > pendiente.expires) {
    return ctx.reply("⌛ La confirmación expiró.");
  }

  if (isEc2RebootInProgress()) {
    return ctx.reply("⚠️ Ya hay un reinicio en proceso.");
  }

  try {
    await ctx.reply("🔄 Solicitando reinicio a AWS...");

    await rebootEc2();

    await ctx.reply(
      "✅ SOLICITUD DE REINICIO ENVIADA\n\n" +
      `Servidor: ${INSTANCE_NAME}\n` +
      `ID: ${INSTANCE_ID}\n\n` +
      "AWS aceptó la solicitud.\n" +
      "El reinicio puede tardar unos minutos.\n\n" +
      "Usa /ec2_status para consultar su estado."
    );
  } catch (error) {
    if (error && error.code === "OPERATION_IN_PROGRESS") {
      return ctx.reply("⚠️ Ya hay un reinicio en proceso.");
    }

    console.error("Error reiniciando EC2:", error.message);

    await ctx.reply(
      "❌ No se pudo confirmar el reinicio.\n" +
      "Revisa los logs del bot y el estado en AWS."
    );
  }
}

module.exports = {
  ec2Status,
  ec2Restart,
  ec2Confirmar
};
