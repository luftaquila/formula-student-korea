// SQLite INSERT OR IGNORE can leave gaps in the sequence. Only the server's
// ordered query establishes coverage across a disconnect, never id arithmetic.
export function createWirelessReplay({ fetchPage, deliver, onRetentionLimit, capacity = 4096 }) {
  let confirmed = null;
  let through = 0;
  let generation = 0;
  let retry = null;
  let delay = 1000;
  const waiting = new Map();

  function dispatch(event) {
    if (event.id <= confirmed) return;
    deliver(event);
    confirmed = event.id;
  }

  function live(event) {
    if (!Number.isSafeInteger(event?.id) || event.id <= 0 || confirmed == null || event.id <= confirmed) return;
    if (confirmed >= through) return dispatch(event);
    waiting.set(event.id, event);
    // A long outage must not grow a second unbounded event store. These live
    // rows have committed, so include them in the next server read instead.
    if (waiting.size > capacity) {
      through = Math.max(through, ...waiting.keys());
      waiting.clear();
    }
  }

  async function recover(mine) {
    try {
      while (confirmed < through) {
        const { rows, retentionFloor } = await fetchPage(confirmed, 1000);
        if (mine !== generation) return;
        if (!Array.isArray(rows) || !rows.length) throw new Error("Incomplete wireless replay");
        let previous = confirmed;
        for (const row of rows) {
          if (!Number.isSafeInteger(row?.id) || row.id <= previous) throw new Error("Invalid event order");
          previous = row.id;
        }
        if (confirmed < retentionFloor && rows[0].id > confirmed + 1) {
          onRetentionLimit?.(confirmed, rows[0].id);
        }
        for (const row of rows) dispatch(row);
      }
      for (const event of [...waiting.values()].sort((a, b) => a.id - b.id)) dispatch(event);
      waiting.clear();
      delay = 1000;
    } catch {
      if (mine !== generation) return;
      retry = setTimeout(() => recover(mine), delay);
      delay = Math.min(30000, delay * 2);
    }
  }

  function disconnect() {
    clearTimeout(retry);
    generation++;
  }

  function init(lastId) {
    disconnect();
    if (!Number.isSafeInteger(lastId) || lastId < 0) return;
    if (confirmed == null || lastId < confirmed) {
      // Initial page or a restored database. Never replay historical runs.
      confirmed = through = lastId;
      waiting.clear();
      return;
    }
    through = lastId;
    return recover(generation);
  }

  return { live, init, disconnect };
}
