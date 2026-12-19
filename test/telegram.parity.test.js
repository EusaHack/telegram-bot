const test = require("node:test");
const assert = require("node:assert/strict");

const { createTelegramBot } = require("../bot");
const { createWatchAuthService } = require("../services/watchAuthService");

function makeUpdate({ text, userId = 12345, chatId = 12345, chatType = "private" }) {
  return {
    update_id: Math.floor(Math.random() * 100000),
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: chatType },
      from: { id: userId, is_bot: false, first_name: "Owner" },
      text,
      entities: text.startsWith("/")
        ? [{ offset: 0, length: text.split(/\s+/)[0].length, type: "bot_command" }]
        : []
    }
  };
}

test("Telegram bot mantiene seguridad por usuario/chat privado y comandos /start, /cita y /watch_*", async () => {
  const authService = createWatchAuthService({ staticReadToken: "", tokensJson: "" });
  const bot = createTelegramBot({
    token: "123456:fake-token",
    userId: "12345",
    authService
  });

  const sentMessages = [];
  bot.api.request = async (method, params) => {
    sentMessages.push({ method, params });
    return { message_id: sentMessages.length };
  };

  // Usuario NO autorizado -> ignorado
  await bot.handleUpdate(makeUpdate({ text: "/start", userId: 99999, chatId: 99999 }));
  assert.equal(sentMessages.length, 0);

  // Chat grupal (no privado) -> ignorado
  await bot.handleUpdate(makeUpdate({ text: "/start", userId: 12345, chatId: -1001, chatType: "group" }));
  assert.equal(sentMessages.length, 0);

  // Usuario autorizado en chat privado -> /start responde
  await bot.handleUpdate(makeUpdate({ text: "/start", userId: 12345, chatId: 12345 }));
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].params.text, /ADMINISTRADOR VPS/);
  assert.match(sentMessages[0].params.text, /\/watch_pair/);

  // /cita valida entrada y genera confirmación Telegram existente
  await bot.handleUpdate(makeUpdate({ text: "/cita 21527 cancelled", userId: 12345, chatId: 12345 }));
  assert.equal(sentMessages.length, 2);
  assert.match(sentMessages[1].params.text, /CONFIRMAR CAMBIO DE CITA/);
  assert.match(sentMessages[1].params.text, /\/confirmarcita /);

  // /watch_pair genera código de emparejamiento válido para intercambio HTTP
  await bot.handleUpdate(makeUpdate({ text: "/watch_pair read GT5", userId: 12345, chatId: 12345 }));
  assert.equal(sentMessages.length, 3);
  const pairMsg = sentMessages[2].params.text;
  assert.match(pairMsg, /EMPAREJAMIENTO SMARTWATCH/);
  const codeMatch = pairMsg.match(/Código único:\s*([A-Z0-9]+)/);
  assert.ok(codeMatch, "Debe incluir código único de emparejamiento");

  const exchanged = authService.exchangePairingCode({ pairingCode: codeMatch[1] });
  assert.ok(exchanged.accessToken.length >= 64);

  // /watch_devices lista la sesión activa sin exponer el token
  await bot.handleUpdate(makeUpdate({ text: "/watch_devices", userId: 12345, chatId: 12345 }));
  assert.equal(sentMessages.length, 4);
  assert.match(sentMessages[3].params.text, new RegExp(exchanged.identityId));
  assert.equal(sentMessages[3].params.text.includes(exchanged.accessToken), false);

  // /watch_revoke all revoca el token inmediatamente
  await bot.handleUpdate(makeUpdate({ text: "/watch_revoke all", userId: 12345, chatId: 12345 }));
  assert.equal(sentMessages.length, 5);
  assert.match(sentMessages[4].params.text, /Se revocaron 1 sesión/);

  assert.throws(
    () => authService.authenticateAuthorizationHeader(`Bearer ${exchanged.accessToken}`),
    /No autorizado/
  );
});
