import { clientIp, createMinuteWindow, kioskRegisterLimiter } from "../../../../../shared/server/request-window.mjs";

export function createRegistrationRateLimits({ logger, now }) {
  const window = createMinuteWindow(now);
  function lookupRateLimit(req, res, next) {
    const ip = clientIp(req);
    const count = window.count(ip);
    if (count > 60) {
      if (count === 61) logger.warn(req, "registration.lookup", { reason: "rate_limit", count, ip }, "public");
      return res.status(429)
        .json({ code: "RATE_LIMITED", message: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." });
    }
    next();
  }
  return { close: window.close, lookupRateLimit, kioskRegisterRateLimit: kioskRegisterLimiter(window) };
}
