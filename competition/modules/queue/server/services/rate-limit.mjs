import { clientIp, createMinuteWindow, kioskRegisterLimiter } from "../../../../../shared/server/request-window.mjs";

export function createQueueRateLimits({ now } = {}) {
  const window = createMinuteWindow(now);
  function rateLimit(req, res, next) {
    if (window.count(clientIp(req)) > 30) return res.status(429).send("요청이 너무 많습니다.");
    next();
  }
  return { close: window.close, rateLimit, kioskRegisterRateLimit: kioskRegisterLimiter(window) };
}
