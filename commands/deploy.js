const {
  isDeployInProgress,
  runDeploy
} = require("../services/deployService");

module.exports = async (ctx) => {
  if (isDeployInProgress()) {
    return ctx.reply("⚠️ Ya existe un despliegue en proceso.");
  }

  await ctx.reply("🚀 Iniciando despliegue...");

  try {
    const result = await runDeploy();

    await ctx.reply(
      "✅ Despliegue completado\n\n" +
      (result.rawOutput || "Sin salida").slice(-3500)
    );
  } catch (error) {
    if (error && error.code === "OPERATION_IN_PROGRESS") {
      return ctx.reply("⚠️ Ya existe un despliegue en proceso.");
    }

    console.error(error);
    await ctx.reply(
      "❌ Error durante el despliegue.\n" +
      "Revisa los logs del bot."
    );
  }
};
