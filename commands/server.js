const {
  getServerStatus,
  formatServerTelegram
} = require("../services/serverService");

module.exports = async (ctx) => {
  try {
    const data = await getServerStatus();
    await ctx.reply(formatServerTelegram(data));
  } catch (error) {
    console.error(error);
    await ctx.reply("❌ No se pudo consultar el servidor.");
  }
};
