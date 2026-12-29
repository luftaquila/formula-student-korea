import { clientIp } from "./request-window.mjs";
import { access, authorizePrincipal } from "../common/access-control.js";

// Protected streams must close on either loss of access or unavailable Auth.
// The browser can reconnect through the normal HTTP access check.
export function protectedStream(app, logger, permission) {
  const requirement = access.permission(permission);
  return {
    meta: ({ user }) => ({ email: user?.email, role: user?.role, permissions: user?.permissions || [] }),
    async revalidate(meta) {
      const reject = (reason, error) => {
        logger.warn(null, "sse.revalidate", { reason, permission, error }, meta.email, meta);
        return null;
      };
      if (!meta.email) return reject("invalid_user");
      let result;
      try {
        result = await app.validateUser(meta.email, meta);
      } catch (error) {
        return reject("auth_error", error?.message || String(error));
      }
      if (!result?.valid) return reject(result?.transient ? "auth_unavailable" : "invalid_user", result?.error);
      const { role, permissions } = result;
      if (!authorizePrincipal({ kind: "human", role, permissions }, requirement)) {
        return reject("permission_revoked");
      }
      return { ...meta, role, permissions };
    },
  };
}

export function createSSEManager(maxClients = 200, { logger = null } = {}) {
  // 각 클라이언트는 { res, meta }. meta에는 연결 시점의 { ip, ...(metaFn 결과) }가 담긴다.
  // role 같은 값을 metaFn으로 넣으면 broadcast의 filterFn으로 대상을 좁힐 수 있다.
  const clients = new Set();
  let closed = false;
  // per-IP 연결 수(선택적 상한용).
  const ipCounts = new Map();

  // 용량 거부(503/429)·init 스냅샷 실패는 운영자가 봐야 하는 이벤트지만, DoS·깨진
  // initDataFn 아래에서는 초당 수백 번 발생할 수 있어 같은 사유는 60초에 1회만 남긴다.
  const lastWarnAt = new Map();
  function warnThrottled(req, action, reason, detail) {
    if (!logger) return;
    const now = Date.now();
    const key = `${action}:${reason}`;
    if (now - (lastWarnAt.get(key) || 0) < 60_000) return;
    lastWarnAt.set(key, now);
    logger.warn(req, action, { reason, ...detail });
  }

  // 백프레셔: 커널 송신 버퍼가 이 이상 밀린(느린/half-open) 클라이언트는 끊는다.
  // SSE 클라이언트는 자동 재연결 + init 스냅샷으로 복구하므로 끊는 것이 안전하다.
  const BACKPRESSURE_BYTES = 4 * 1024 * 1024;

  function removeClient(client) {
    if (!clients.delete(client)) return;
    if (!clients.size) {
      clearInterval(streamTimer);
      streamTimer = null;
    }
    const ip = client.meta?.ip;
    if (ip && ipCounts.has(ip)) {
      const n = ipCounts.get(ip) - 1;
      if (n <= 0) ipCounts.delete(ip);
      else ipCounts.set(ip, n);
    }
  }

  function writeTo(client, message) {
    const { res } = client;
    try {
      // writableLength 미지원(mock) 시 undefined > N === false라 무해.
      if (res.writableLength > BACKPRESSURE_BYTES) {
        removeClient(client);
        res.destroy();
        return;
      }
      res.write(message);
    } catch {
      removeClient(client);
    }
  }

  // broadcast(event, data)            — 전 클라이언트.
  // broadcast(event, data, filterFn)  — filterFn(meta)===true인 연결에만(예: role 필터).
  function broadcast(event, data, filterFn) {
    const safeEvent = String(event).replace(/[\r\n]/g, "");
    const message = `event: ${safeEvent}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) {
      if (filterFn && !filterFn(client.meta)) continue;
      writeTo(client, message);
    }
  }

  let streamTimer;
  function startTimer() {
    if (streamTimer) return;
    streamTimer = setInterval(() => {
      for (const client of clients) writeTo(client, ": keepalive\n\n");
      void revalidateClients();
    }, 30_000);
    streamTimer.unref?.();
  }

  // At most 200 protected streams per manager. With 32 workers and a 3 s
  // Auth timeout even a full sweep fits in one 30 s interval. The shared
  // validator coalesces simultaneous checks for the same user.
  const MAX_CONCURRENT_CHECKS = 32;
  let revalidationPromise = null;
  async function revalidateClients() {
    if (revalidationPromise) return revalidationPromise;
    const pending = [...clients].filter(client => client.revalidate);
    if (!pending.length) return;
    const iterator = pending.values();
    async function checkClients() {
      for (const client of iterator) {
        if (!clients.has(client)) continue;
        let next;
        try {
          next = await client.revalidate(client.meta);
        } catch (error) {
          warnThrottled(null, "sse.revalidate", "error", { error: error.message });
          next = null;
        }
        if (!clients.has(client)) continue;
        if (next == null) {
          try { client.res.end(); } catch {}
          removeClient(client);
        } else {
          client.meta = next;
        }
      }
    }
    const length = Math.min(MAX_CONCURRENT_CHECKS, pending.length);
    revalidationPromise = Promise.all(Array.from({ length }, checkClients));
    try {
      await revalidationPromise;
    } finally {
      revalidationPromise = null;
    }
  }

  // handler(initDataFn)
  // handler(initDataFn, { meta: (req) => ({...}), maxPerIp })
  //  - meta: 연결에 태깅할 메타(예: { role: req.user?.role }) — broadcast filterFn에서 사용.
  //  - maxPerIp: 동일 IP 동시 연결 상한(공개 SSE의 비인증 연결 고갈 DoS 완화).
  //  - revalidate: async (meta) => meta|null. 위 타이머가 주기적으로 호출해 role 등을 재검증.
  function handler(initDataFn, opts = {}) {
    const metaFn = opts.meta || null;
    const maxPerIp = opts.maxPerIp || 0;
    const revalidate = opts.revalidate || null;
    return (req, res) => {
      if (closed) {
        return res.status(503).send("서버가 종료 중입니다. 잠시 후 다시 시도해주세요.");
      }
      if (clients.size >= maxClients) {
        // 상한 도달 = 실제 사용자가 서비스 전체에서 거절당하는 중.
        warnThrottled(req, "sse.rejected", "max_clients", { clients: clients.size });
        return res.status(503).send("연결이 너무 많습니다. 잠시 후 다시 시도해주세요.");
      }
      const ip = clientIp(req);
      if (maxPerIp > 0 && (ipCounts.get(ip) || 0) >= maxPerIp) {
        // per-IP 상한 = DoS 완화 장치가 발동한 것.
        warnThrottled(req, "sse.rejected", "max_per_ip", { count: ipCounts.get(ip) || 0 });
        return res.status(429).send("동시 연결이 너무 많습니다.");
      }

      // Finish the initial read and serialization before committing a 200.
      let snapshot;
      try {
        snapshot = JSON.stringify(initDataFn ? initDataFn(req) : {});
        if (snapshot == null) throw new Error("Missing SSE snapshot");
      } catch (error) {
        warnThrottled(req, "sse.init_failed", "init_data", { error: error.message || String(error) });
        return res.status(503).send("초기 상태를 불러올 수 없습니다.");
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      try {
        res.write(`event: init\ndata: ${snapshot}\n\n`);
      } catch {
        return;
      }

      const meta = { ip, ...(metaFn ? metaFn(req) : {}) };
      const client = { res, meta, revalidate };
      clients.add(client);
      startTimer();
      if (maxPerIp > 0) ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);

      req.on("close", () => removeClient(client));
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    disconnectClients();
  }

  function disconnectClients() {
    for (const client of [...clients]) {
      try { client.res.end(); } catch {}
      removeClient(client);
    }
  }

  return { broadcast, handler, close, disconnectClients, revalidate: revalidateClients };
}
