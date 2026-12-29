// Consume the JSON event frames emitted by the shared SSE server. Network
// chunks may end anywhere, including in a UTF-8 sequence or between fields.
export async function openSse(url, cookie) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error(`SSE connection timeout: ${url}`)), 2_000);
  let response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: cookie ? { Cookie: cookie } : {},
    });
  } finally {
    clearTimeout(timeout);
  }
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    controller.abort();
    throw new Error(`Expected SSE from ${url}, received HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function readFrame(expected, predicate) {
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(buffer);
      if (!boundary) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`SSE ended before ${expected ?? "next event"}`);
        buffer += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const event = frame.match(/^event: (.+)$/m)?.[1];
      if (!event || (expected && event !== expected)) continue;
      const raw = frame.match(/^data: (.+)$/m)?.[1];
      const data = raw ? JSON.parse(raw) : null;
      if (predicate(data)) return { event, data };
    }
  }

  async function nextEvent(expected, predicate = () => true) {
    const timer = setTimeout(() => controller.abort(new Error(`SSE timeout: ${expected ?? "next event"}`)), 2_000);
    try {
      return await readFrame(expected, predicate);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    nextEvent,
    next: async (expected, predicate) => (await nextEvent(expected, predicate)).data,
    async close() {
      if (controller.signal.aborted) return;
      try { await reader.cancel(); } finally { controller.abort(); }
    },
  };
}
