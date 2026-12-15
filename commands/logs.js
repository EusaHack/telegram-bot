const {
  getAppLogs,
  formatLogsTelegram
} = require("../services/logsService");

module.exports = async (ctx) => {
  try {
    const data = await getAppLogs({ lines: 30, appKey: "api" });
    await ctx.reply(formatLogsTelegram(data));
  } catch (error) {
    console.error(error);
    await ctx.reply("❌ No se pudieron obtener los logs.");
  }
};
