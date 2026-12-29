import { MASTER_TICKS_PER_MS, parseEvidence, tickToText, validBootId, validateNodeId } from "./wireless-protocol.mjs";

const TICKS_PER_US = Number(MASTER_TICKS_PER_MS) / 1000;
const link = new Map([["OK", "online"], ["STALE", "degraded"], ["LOST", "lost"]]);
const decimal = value => /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));

export function parseWirelessLine(line) {
  const t = line.trim().split(/\s+/);
  if (t[0] === "E" && t.length === 13 && t.slice(2).every(decimal)) {
    const { event } = parseEvidence({
      node_id: t[1], ev_seq: Number(t[2]), master_tick: t[3], flags: Number(t[4]),
      rssi: Number(t[5]), snr: Number(t[6]), master_boot_id: Number(t[7]),
      sensor_boot_id: Number(t[8]), capture_seq: Number(t[9]), end_seq: Number(t[10]),
      end_tick: t[11], sync_age_ms: Number(t[12]), link_state: "online",
    });
    return event ? { event } : null;
  }
  if (t[0] === "D" && t.length === 27 && validateNodeId(t[1]) && link.has(t[2]) &&
      ["XTAL", "RC"].includes(t[17]) && t.every((v, i) => i < 3 || i === 17 || decimal(v))) {
    return { telemetry: {
      node_id: t[1], link_state: link.get(t[2]), offset_us: Math.round(Number(t[3]) / TICKS_PER_US),
      skew_ppm: Number(t[4]), rx_miss: Number(t[5]), beacon_gap: Number(t[6]),
      last_seen_ms: Number(t[7]), rssi: Number(t[8]), snr: Number(t[9]), latency_ms: Number(t[10]),
      temp_c10: Number(t[11]), batt_mv: Number(t[12]), sec_drop: Number(t[13]),
      provisioned: Number(t[14]), sync_valid: Number(t[15]), skew_valid: Number(t[16]),
      clock_source: t[17].toLowerCase(), sync_age_ms: Number(t[18]),
      capture_overflow: Number(t[19]), event_drop: Number(t[20]),
      queue_depth: Number(t[21]), queue_overflow: Number(t[22]),
      usb_ref_valid: Number(t[23]), usb_ref_ppm: Number(t[24]),
      sensor_boot_id: Number(t[25]), master_boot_id: Number(t[26]),
    } };
  }
  if (t[0] === "T" && t.length === 4 && /^[a-f0-9]{32}$/.test(t[1]) &&
      tickToText(t[2]) != null && /^\d+$/.test(t[3]) && validBootId(Number(t[3]))) {
    return { clock: { request_id: t[1], master_tick: t[2], master_boot_id: Number(t[3]) } };
  }
  return null;
}

export function ackLine(e) {
  return `C ${e.node_id} ${e.ev_seq} ${e.master_tick} ${e.master_boot_id} ${e.sensor_boot_id}`;
}

export function createBridgeBuffer({ ingest, write, rejected }) {
  const events = new Map();
  const telemetry = new Map();
  let busy = false;
  const batch = map => [...map.values()].slice(0, 200);
  return {
    enqueue(row) {
      if (row.event) events.set(ackLine(row.event), row.event);
      if (row.telemetry) telemetry.set(row.telemetry.node_id, row.telemetry);
    },
    async flush() {
      if (busy || (!events.size && !telemetry.size)) return;
      busy = true;
      const sent = batch(events);
      const updates = batch(telemetry);
      for (const update of updates) telemetry.delete(update.node_id);
      try {
        const result = await ingest({ events: sent, telemetry: updates });
        const confirmed = new Set(result.acknowledged.map(ackLine));
        for (const event of sent) {
          const line = ackLine(event);
          // The device owns unconfirmed evidence across a physical disconnect.
          if (confirmed.has(line) && await write(line)) events.delete(line);
        }
        if (result.rejected) rejected(result.rejected);
      } finally {
        busy = false;
      }
    },
  };
}
