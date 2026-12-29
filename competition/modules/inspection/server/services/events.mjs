import { createSSEManager } from "../../../../../shared/server/sse.mjs";

export function createInspectionEvents({ logger, options }) {
  const {
    broadcast: broadcastSSEEvent,
    handler: sseHandler,
    close: closeSse,
    revalidate: revalidateSse,
  } = createSSEManager(200, { logger });

  function broadcastEvent(event, data) {
    broadcastSSEEvent(event, data);
    options.onEvent?.(event, data);
  }

  return {
    broadcastSSEEvent,
    sseHandler,
    closeSse,
    revalidateSse,
    broadcastEvent,
  };
}
