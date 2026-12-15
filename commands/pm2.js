const {
  getPm2Processes,
  formatPm2Telegram
} = require("../services/pm2Service");

module.exports = async (ctx) => {
  try {
    const data = await getPm2Processes();
    await ctx.reply(formatPm2Telegram(data));
  } catch (error) {
    console.error(error);
    await ctx.reply("❌ No se pudieron consultar los procesos PM2.");
  }
};
