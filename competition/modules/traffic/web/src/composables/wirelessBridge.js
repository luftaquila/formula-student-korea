import { createBridgeBuffer, parseWirelessLine } from "../../../lib/wireless-lines.mjs";

// The port, locks, writers and pending delivery queue belong to one connection.
// No response from an earlier open/ingest may write to its successor.
export function createWirelessBridge({
  navigator: browser = globalThis.navigator, document: page = globalThis.document,
  ingest, reportClock, offline, setConnected, error, occupied,
}) {
  let active = null;
  let closing = null;
  const current = session => active === session;
  const encoder = new TextEncoder();

  function transmit(session, line) {
    const send = async () => {
      if (!current(session) || !session.port?.writable) return false;
      let writer;
      try {
        writer = session.port.writable.getWriter();
        await writer.write(encoder.encode(line + "\n"));
        return current(session);
      } catch (e) {
        if (current(session)) error(`전송 실패: ${e.message}`);
        return false;
      } finally {
        writer?.releaseLock();
      }
    };
    session.writes = session.writes.then(send, send);
    return session.writes;
  }

  async function keepAwake(session) {
    if (!browser.wakeLock || session.acquiring || (session.lock && !session.lock.released)) return;
    session.acquiring = true;
    try {
      const lock = await browser.wakeLock.request("screen");
      if (current(session)) session.lock = lock;
      else await lock.release();
    } catch { /* wake locks are optional */ }
    finally { session.acquiring = false; }
  }

  function handleLine(session, line) {
    const row = parseWirelessLine(line);
    if (!row) return;
    if (row.clock) {
      reportClock(row.clock).catch(e => {
        if (current(session)) error(`마스터 시각 확인 실패: ${e.message}`);
      });
      return;
    }
    session.queue.enqueue(row);
    if (row.event && session.scheduled == null) {
      session.scheduled = setTimeout(() => {
        session.scheduled = null;
        session.flush();
      }, 0);
    }
  }

  async function read(session) {
    const decoder = new TextDecoder();
    let partial = "";
    try {
      while (current(session)) {
        const { value, done } = await session.reader.read();
        if (!current(session) || done) break;
        const lines = (partial + decoder.decode(value, { stream: true })).split("\n");
        partial = lines.pop();
        for (const line of lines) handleLine(session, line);
        if (partial.length > 1024) partial = "";
      }
    } catch { /* cancel or unplug */ }
    finally {
      session.reader.releaseLock();
      session.reader = null;
      if (current(session)) disconnected();
    }
  }

  function disconnected() {
    error("마스터 연결이 끊어졌습니다.");
    void close();
  }

  async function open() {
    if (!browser?.serial) { error("이 브라우저는 Web Serial을 지원하지 않습니다."); return false; }
    if (active || closing) return false;
    if (occupied()) { error("이미 다른 PC가 마스터에 연결되어 있습니다."); return false; }
    const session = { writes: Promise.resolve(), abort: new AbortController() };
    active = session;
    try {
      const port = await browser.serial.requestPort({ filters: [{ usbVendorId: 0x1999, usbProductId: 0x0515 }] });
      if (!current(session)) return false;
      session.port = port;
      session.opening = port.open({ baudRate: 115200 });
      await session.opening;
      if (!current(session)) return false;
      session.reader = port.readable.getReader();
      session.queue = createBridgeBuffer({
        ingest: body => ingest(body, session.abort.signal),
        write: line => transmit(session, line),
        rejected: count => error(`서버가 무선 이벤트 ${count}건을 거부했습니다.`),
      });
      session.flush = () => {
        if (!current(session)) return;
        session.queue.flush().catch(e => {
          if (current(session)) error(`서버 전송 실패(재시도 예정): ${e.message}`);
        });
      };
      session.visible = () => {
        if (page.visibilityState === "visible") void keepAwake(session);
      };
      session.disconnect = e => {
        if (current(session) && e.target === port) disconnected();
      };
      browser.serial.addEventListener("disconnect", session.disconnect);
      page?.addEventListener("visibilitychange", session.visible);
      session.connected = true;
      setConnected(true);
      void keepAwake(session);
      void transmit(session, "?STATUS");
      session.timer = setInterval(session.flush, 2000);
      session.reading = read(session);
      return current(session);
    } catch (e) {
      if (current(session)) {
        error(`마스터 연결 실패: ${e.message}`);
        await close();
      }
      return false;
    }
  }

  function close() {
    const session = active;
    if (!session) return closing ?? Promise.resolve();
    active = null;
    clearInterval(session.timer);
    clearTimeout(session.scheduled);
    session.abort.abort();
    if (session.disconnect) browser.serial.removeEventListener("disconnect", session.disconnect);
    if (session.visible) page?.removeEventListener("visibilitychange", session.visible);
    setConnected(false);
    closing = (async () => {
      try { await session.lock?.release(); } catch { /* already released */ }
      try { await session.opening; } catch { /* open failed */ }
      try { await session.reader?.cancel(); } catch { /* unplugged */ }
      await Promise.allSettled([session.reading, session.writes]);
      try { await session.port?.close(); } catch { /* unplugged */ }
      if (session.connected) {
        try { await offline(); } catch { /* server timeout also releases the bridge */ }
      }
    })().finally(() => { closing = null; });
    return closing;
  }

  function command(cmd) {
    if (active?.connected && cmd?.action === "clock" && /^[a-f0-9]{32}$/.test(cmd.request_id)) {
      return transmit(active, `T ${cmd.request_id}`);
    }
  }

  return { open, close, command };
}
