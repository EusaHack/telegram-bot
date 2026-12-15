const { sendError } = require("./security");

function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  keyGenerator = (req) => req.ip || "unknown",
  nowFn = () => Date.now(),
  onLimit = null
} = {}) {
  const buckets = new Map();

  function cleanup(now) {
    if (buckets.size < 1000) return;
    for (const [k, entry] of buckets.entries()) {
      if (now >= entry.resetAt) {
        buckets.delete(k);
      }
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = nowFn();
    cleanup(now);

    const key = String(keyGenerator(req) || "unknown");
    let entry = buckets.get(key);

    if (!entry || now >= entry.resetAt) {
      entry = {
        count: 0,
        resetAt: now + windowMs
      };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (entry.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));

      if (typeof onLimit === "function") {
        onLimit(req, retryAfterSeconds);
      }

      return sendError(res, {
        status: 429,
        message: "Demasiadas solicitudes. Intenta más tarde.",
        code: "RATE_LIMITED",
        details: { retryAfterSeconds }
      });
    }

    next();
  };
}

module.exports = {
  createRateLimiter
};
