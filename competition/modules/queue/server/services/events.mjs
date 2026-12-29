import { createSSEManager } from "../../../../../shared/server/sse.mjs";

export function createQueueEvents({ logger, getActiveInspections, getBoothsForType, inspections }) {
  /* ============================================
   SSE (Server-Sent Events) 설정
   ============================================ */
  const {
    broadcast: broadcastEvent,
    handler: sseHandler,
    close: closeSse,
    disconnectClients,
  } = createSSEManager(200, { logger });

  // 저장은 이미 끝났다. 스냅샷 실패 시 연결을 닫아 init으로 복구하고 후속 SMS는 계속 처리한다.
  function snapshot(event, type, read) {
    try {
      broadcastEvent(event, read());
    } catch (error) {
      logger.warn(null, "queue.sse_broadcast", { event, type, error: error.message || String(error) });
      disconnectClients();
    }
  }

  function broadcastQueue(type) {
    snapshot("queue", type, () => ({ type, activeInspections: getActiveInspections() }));
  }

  function broadcastBooth(type) {
    snapshot("booth", type, () => ({ type, booths: getBoothsForType(type) }));
  }

  function broadcastInspections() {
    snapshot("inspections", null, () => ({ activeInspections: getActiveInspections() }));
  }

  function broadcastPenalties() {
    // SSE endpoint is public, so only broadcast an invalidation signal. Authorized
    // clients fetch the protected penalty list separately.
    broadcastEvent("penalties", {});
  }

  const updates = { queue: broadcastQueue, booth: broadcastBooth, penalties: broadcastPenalties };

  function broadcastChanges({ type, events }) {
    for (const event of events) updates[event](type);
  }

  function sourceEvent(event, data) {
    broadcastEvent(event, data);
    if (event !== "entries") return;
    // TeamStore applies renumber/deactivation cleanup before this callback. Reuse
    // the module's existing invalidations so open clients also discard queue and
    // booth state that referred to the previous canonical team row.
    broadcastQueue(null);
    for (const type of Object.keys(inspections)) broadcastBooth(type);
  }

  return {
    broadcastChanges,
    sseHandler,
    closeSse,
    broadcastQueue,
    broadcastBooth,
    broadcastInspections,
    broadcastPenalties,
    sourceEvent,
  };
}
