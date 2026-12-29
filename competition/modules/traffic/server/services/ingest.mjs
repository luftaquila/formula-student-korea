import { CAPTURE_CHECKPOINT, ackKey, nodeId, parseEvidence, validBootId } from "../../lib/wireless-protocol.mjs";

const real = value => Number.isFinite(value) ? value : null;
const integer = value => Number.isFinite(value) ? Math.trunc(value) : null;
const count = value => Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
const flag = value => value === 0 || value === 1 || typeof value === "boolean" ? Number(value) : null;

export function normalizeTelemetry(t, now) {
  const node_id = nodeId(t?.node_id);
  if (!node_id) return { error: "tel.node_id" };
  const age = Number.isFinite(t.last_seen_ms) && t.last_seen_ms >= 0 ? integer(t.last_seen_ms) : null;
  const heard = new Date(now - (age ?? 0));
  if (!Number.isFinite(heard.getTime())) return { error: "tel.last_seen_ms" };
  return { node_id, entry: {
    rssi: real(t.rssi), snr: real(t.snr),
    offset_us: integer(t.offset_us), skew_ppm: real(t.skew_ppm), latency_ms: real(t.latency_ms),
    rx_miss: integer(t.rx_miss), beacon_gap: integer(t.beacon_gap),
    temp_c10: integer(t.temp_c10), batt_mv: integer(t.batt_mv),
    sec_drop: integer(t.sec_drop), provisioned: flag(t.provisioned),
    sensor_boot_id: validBootId(t.sensor_boot_id) ? t.sensor_boot_id : null,
    master_boot_id: validBootId(t.master_boot_id) ? t.master_boot_id : null,
    sync_valid: flag(t.sync_valid), skew_valid: flag(t.skew_valid),
    clock_source: ["xtal", "rc"].includes(t.clock_source) ? t.clock_source : null,
    sync_age_ms: count(t.sync_age_ms), capture_overflow: count(t.capture_overflow),
    event_drop: count(t.event_drop), queue_depth: count(t.queue_depth), queue_overflow: count(t.queue_overflow),
    usb_ref_valid: flag(t.usb_ref_valid), usb_ref_ppm: integer(t.usb_ref_ppm),
    link_state: typeof t.link_state === "string" ? t.link_state : null,
    last_seen: heard.toISOString(),
  } };
}

// Reboots and TTL evictions reset the counter baseline. The internal marker
// must never appear in the public telemetry payload.
export function prepareBatch(events, telemetry, liveTelemetry, now = Date.now()) {
  const reasons = {};
  const captures = [];
  const staged = new Map();
  const updates = [];
  const security = [];
  let rejected = 0;
  function reject(reason) {
    rejected++;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  for (const row of events) {
    const { error, event } = parseEvidence(row);
    if (error) reject(error);
    else captures.push(event);
  }
  for (const row of telemetry) {
    const { error, node_id: node, entry } = normalizeTelemetry(row, now);
    if (error) {
      reject(error);
      continue;
    }
    const prev = staged.get(node) ?? liveTelemetry.get(node);
    if (Number.isFinite(prev?.sec_drop) && entry.sec_drop != null && entry.sec_drop > prev.sec_drop) {
      security.push({ node, sec_drop: entry.sec_drop, delta: entry.sec_drop - prev.sec_drop });
    }
    if (entry.provisioned === 0 && !prev?._provWarned) security.push({ node, unprovisioned: true });
    const warned = entry.provisioned == null ? !!prev?._provWarned : entry.provisioned === 0;
    staged.set(node, { ...entry, _provWarned: warned });
    updates.push({ node_id: node, ...entry });
  }
  return { captures, staged, updates, security, rejected, reasons };
}

// Keep INSERT and ACK classification in the caller's timing transaction.
// Duplicate keys may be acknowledged again when a prior response was lost.
export function storeEvidence(db, captures) {
  const insert = db.prepare(`
    INSERT INTO wireless_event (
      node_id, master_tick, ev_seq, rssi, snr, link_state, master_boot_id, sensor_boot_id,
      capture_seq, end_seq, end_tick, flags, sync_age_ms
    ) VALUES (
      @node_id, @master_tick, @ev_seq, @rssi, @snr, @link_state, @master_boot_id, @sensor_boot_id,
      @capture_seq, @end_seq, @end_tick, @flags, @sync_age_ms
    ) ON CONFLICT(node_id, ev_seq, master_tick, master_boot_id, sensor_boot_id) DO NOTHING
    RETURNING *
  `);
  const inserted = [];
  const acknowledged = [];
  let stored = 0;
  let deduped = 0;
  for (const event of captures) {
    const saved = insert.get(event);
    if (saved) inserted.push(saved);
    if (!(event.flags & CAPTURE_CHECKPOINT)) {
      if (saved) stored++;
      else deduped++;
    }
    acknowledged.push(ackKey(event));
  }
  return { inserted, acknowledged, stored, deduped };
}
