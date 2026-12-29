// Caddy supplies the client IP. Other deployments and tests fall back to the
// first forwarded address and then the socket's address.
export function clientIp(req) {
  return req.headers?.["x-real-ip"]?.trim() ||
    req.headers?.["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || "";
}

export function createMinuteWindow(now = () => Date.now()) {
  const entries = new Map();
  function count(key) {
    const time = now();
    // A hit never extends a window. Insertion order is expiry order, so each
    // stale entry is visited once and no cleanup interval outlives its owner.
    for (const [k, entry] of entries) {
      if (entry.resetAt > time) break;
      entries.delete(k);
    }
    let entry = entries.get(key);
    if (!entry || entry.resetAt <= time) {
      entry = { count: 0, resetAt: time + 60_000 };
      entries.set(key, entry);
    }
    return ++entry.count;
  }
  return { count, close: () => entries.clear() };
}

export function kioskRegisterLimiter(window) {
  return (req, res, next) => {
    if (req.user?.kind !== "device") return next();
    if (window.count(`device:${req.user.id}:${clientIp(req)}`) > 30) {
      return res.status(429).json({ code: "DEVICE_RATE_LIMITED" });
    }
    next();
  };
}
