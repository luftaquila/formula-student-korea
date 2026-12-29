// Keep these values in sync with config.h and protocol.h (host contract test).
export const WIRELESS_PROTOCOL_VERSION = 9;
export const MASTER_TICKS_PER_MS = 16000n;
export const WIRELESS_SYNC_MAX_AGE_MS = 7000;
export const WIRELESS_MAX_SKEW_PPM = 100;
export const CAPTURE_HEALTH = 0x0f;
export const CAPTURE_LOSS = 0x10;
export const CAPTURE_CHECKPOINT = 0x20;
export const CAPTURE_TIME_UNKNOWN = 0x40;
const ALL_FLAGS = CAPTURE_HEALTH | CAPTURE_LOSS | CAPTURE_CHECKPOINT | CAPTURE_TIME_UNKNOWN;

export const healthyCapture = row =>
  row.flags === CAPTURE_HEALTH && row.sync_age_ms <= WIRELESS_SYNC_MAX_AGE_MS;
export const healthyCheckpoint = row =>
  row.flags === (CAPTURE_HEALTH | CAPTURE_CHECKPOINT) && row.sync_age_ms <= WIRELESS_SYNC_MAX_AGE_MS;

export function validateNodeId(s) {
  return typeof s === "string" && /^[A-Za-z0-9_\-:.]{1,64}$/.test(s);
}

export function nodeId(value) {
  const id = Number.isSafeInteger(value) ? String(value) : value;
  return validateNodeId(id) ? id : null;
}

export function tickToText(v) {
  if (v == null) return null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return String(v);
  if (typeof v === "string" && /^\d{1,20}$/.test(v) && BigInt(v) <= (1n << 64n) - 1n) return v;
  return undefined;
}

export function validBootId(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

export function ackKey(event) {
  const { node_id, ev_seq, master_tick, master_boot_id, sensor_boot_id } = event;
  return { node_id, ev_seq, master_tick, master_boot_id, sensor_boot_id };
}

export function parseEvidence(e) {
  const node_id = nodeId(e?.node_id);
  if (!node_id) return { error: "node_id" };
  const master_tick = tickToText(e.master_tick);
  const end_tick = tickToText(e.end_tick);
  if (master_tick == null) return { error: "master_tick" };
  if (!Number.isInteger(e.ev_seq) || e.ev_seq < 0 || e.ev_seq > 0xffff) return { error: "ev_seq" };
  if (!validBootId(e.master_boot_id)) return { error: "master_boot_id" };
  if (
    !validBootId(e.sensor_boot_id) || !validBootId(e.capture_seq) || !validBootId(e.end_seq) ||
    end_tick == null || !Number.isInteger(e.flags) || e.flags < 0 || e.flags > ALL_FLAGS ||
    !Number.isInteger(e.sync_age_ms) || e.sync_age_ms < 0 || e.sync_age_ms > 65535 ||
    ((e.end_seq - e.capture_seq) >>> 0) >= 0x80000000 ||
    (!(e.flags & CAPTURE_LOSS) && (e.end_seq !== e.capture_seq || end_tick !== master_tick)) ||
    (e.flags & CAPTURE_LOSS && e.flags & CAPTURE_CHECKPOINT)
  ) return { error: "capture_evidence" };

  return { event: {
    ...ackKey(e), node_id, master_tick, end_tick,
    capture_seq: e.capture_seq, end_seq: e.end_seq, flags: e.flags, sync_age_ms: e.sync_age_ms,
    rssi: Number.isFinite(e.rssi) ? e.rssi : null,
    snr: Number.isFinite(e.snr) ? e.snr : null,
    link_state: typeof e.link_state === "string" ? e.link_state : null,
  } };
}
