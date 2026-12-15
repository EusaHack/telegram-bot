const crypto = require("node:crypto");

function attachRequestContext(req, res, next) {
  const incoming = req.get("x-request-id");
  const validIncoming =
    typeof incoming === "string" && /^[A-Za-z0-9._:-]{6,64}$/.test(incoming.trim());

  req.requestId = validIncoming ? incoming.trim() : crypto.randomUUID();
  req.startTimeMs = Date.now();

  res.setHeader("X-Request-Id", req.requestId);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");

  next();
}

function sendSuccess(res, { status = 200, message = "OK", data = {} } = {}) {
  return res.status(status).json({
    ok: true,
    message,
    data,
    requestId: res.req.requestId
  });
}

function sendError(res, { status = 500, message = "Error interno", code = "INTERNAL_ERROR", details = undefined } = {}) {
  const errorObj = { code };
  if (details !== undefined) {
    errorObj.details = details;
  }

  return res.status(status).json({
    ok: false,
    message,
    error: errorObj,
    requestId: res.req.requestId
  });
}

module.exports = {
  attachRequestContext,
  sendSuccess,
  sendError
};
