import { ref, watch } from "vue";
import { createServiceSSE, parseSSEData } from "@shared/browser/useSSE.js";
import { fetchWirelessEvents } from "./useApi";
import { createWirelessReplay } from "../../../lib/wireless-replay.mjs";

const {
  on,
  useSSE: useConnection,
  reconnected,
  connected: streamConnected,
} = createServiceSSE("/competition/api/v1/traffic", "/api/events", data =>
  Array.isArray(data?.recordFiles) && Array.isArray(data?.wireless?.sessions) &&
  Number.isSafeInteger(data.wireless.lastEventId) && data.wireless.lastEventId >= 0,
);

// Shared state across all components
const recordFiles = ref([]);
const selectedFile = ref(localStorage.getItem("traffic-last-file") || null);
const lastUpdate = ref(null);
const lastEntriesUpdate = ref(null);
const eventModes = ref({});
const recordVisibility = ref({});
const liveAttempts = ref({});

// 무선 LoRa 계측 실시간 상태
const wirelessLight = ref(null);
const wirelessMapping = ref([]);
const wirelessTelemetry = ref({}); // node_id -> { rssi, snr, offset_us, skew_ppm, latency_ms, link_state, last_seen }
const wirelessBridge = ref({ online: false, last_seen: null });
const wirelessSessions = ref({}); // event_type -> { armed, start_tick, result, lap_times, team, event_name, controller, ... }
const wirelessQualityFaults = ref({}); // event_type -> 마지막 자동 중단 원인
// wireless:event는 last-value ref로 모으면 빠른 연속 이벤트가 합쳐지므로 fan-out 사용
const wirelessEventSubs = new Set();
export function onWirelessEvent(fn) {
  wirelessEventSubs.add(fn);
  return () => wirelessEventSubs.delete(fn);
}
// Fresh hardware clock requests are handled by the attached bridge.
const wirelessCommandSubs = new Set();
export function onWirelessCommand(fn) {
  wirelessCommandSubs.add(fn);
  return () => wirelessCommandSubs.delete(fn);
}
export {
  wirelessLight,
  wirelessMapping,
  wirelessTelemetry,
  wirelessBridge,
  wirelessSessions,
  wirelessQualityFaults,
};

const replay = createWirelessReplay({
  fetchPage: fetchWirelessEvents,
  deliver(event) {
    for (const fn of wirelessEventSubs) {
      try { fn(event); } catch (error) { console.error("무선 이벤트 표시 실패", error); }
    }
  },
  onRetentionLimit(since, first) {
    console.warn("무선 통과 목록의 조회 범위가 보존 한도를 벗어났습니다.", { since, first });
  },
});
watch(streamConnected, connected => {
  if (!connected) replay.disconnect();
}, { flush: "sync" });

watch(selectedFile, (v) => {
  if (v) localStorage.setItem("traffic-last-file", v);
  else localStorage.removeItem("traffic-last-file");
});

on("init", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  recordFiles.value = data.recordFiles;
  if (data.eventModes) {
    const modes = {};
    for (const m of data.eventModes) modes[m.event_type] = !!m.enabled;
    eventModes.value = modes;
  }
  if (data.recordVisibility) {
    recordVisibility.value = data.recordVisibility;
  }
  const receivedAt = Date.now();
  liveAttempts.value = Object.fromEntries(
    (data.liveAttempts || []).map((attempt) => [
      attempt.event_type,
      { ...attempt, received_at: receivedAt },
    ]),
  );
  if (data.wireless) {
    wirelessLight.value = data.wireless.light || null;
    wirelessMapping.value = data.wireless.mapping || [];
    const tmap = {};
    for (const t of data.wireless.telemetry || []) tmap[t.node_id] = t;
    wirelessTelemetry.value = tmap;
    wirelessBridge.value = data.wireless.bridge || { online: false, last_seen: null };
    const smap = {};
    for (const s of data.wireless.sessions || []) smap[s.event_type] = s;
    wirelessSessions.value = smap;
    const fmap = {};
    for (const fault of data.wireless.qualityFaults || []) {
      if (fault?.event_type && fault?.fault_id) fmap[fault.event_type] = fault;
    }
    wirelessQualityFaults.value = fmap;
    replay.init(data.wireless.lastEventId);
  }
});

on("wireless:event", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  for (const ev of data.events || []) replay.live(ev);
});

on("wireless:telemetry", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  const m = { ...wirelessTelemetry.value };
  for (const t of data.telemetry || []) m[t.node_id] = t;
  wirelessTelemetry.value = m;
});

on("wireless:light", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  wirelessLight.value = data;
});

on("wireless:mapping", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  if (data.deleted) {
    wirelessMapping.value = wirelessMapping.value.filter((m) => m.node_id !== data.node_id);
  } else {
    const others = wirelessMapping.value.filter((m) => m.node_id !== data.node_id);
    wirelessMapping.value = [...others, data];
  }
});

on("wireless:bridge", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  wirelessBridge.value = data;
});

export function applyWirelessSession(data) {
  if (!data?.event_type) return;
  const current = wirelessSessions.value[data.event_type];
  if (current?.updated_at && data.updated_at && data.updated_at < current.updated_at) return;
  wirelessSessions.value = { ...wirelessSessions.value, [data.event_type]: data };
}
on("wireless:session", e => applyWirelessSession(parseSSEData(e)));

on("wireless:quality-fault", (e) => {
  const data = parseSSEData(e);
  if (!data?.event_type) return;
  const next = { ...wirelessQualityFaults.value };
  if (data.cleared) delete next[data.event_type];
  else if (data.fault_id) next[data.event_type] = data;
  wirelessQualityFaults.value = next;
});

on("wireless:command", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  for (const fn of wirelessCommandSubs) {
    try { fn(data); } catch { /* subscriber error ignored */ }
  }
});

on("live-attempt", (e) => {
  const data = parseSSEData(e);
  if (!data?.event_type) return;
  const next = { ...liveAttempts.value };
  if (data.active) next[data.event_type] = { ...data, received_at: Date.now() };
  else delete next[data.event_type];
  liveAttempts.value = next;
});

on("records", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  recordFiles.value = data.recordFiles;
  lastUpdate.value = {
    ...data,
    timestamp: Date.now(),
  };
});

on("entries", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  lastEntriesUpdate.value = { ...data, timestamp: Date.now() };
});

on("record-visibility", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  recordVisibility.value = { ...recordVisibility.value, [data.name]: !!data.visible };
});

on("event-mode", (e) => {
  const data = parseSSEData(e);
  if (!data) return;
  eventModes.value = { ...eventModes.value, [data.event_type]: !!data.enabled };
});

export function useSSE() {
  const { connected } = useConnection();

  return {
    recordFiles,
    selectedFile,
    lastUpdate,
    lastEntriesUpdate,
    eventModes,
    recordVisibility,
    liveAttempts,
    connected,
    reconnected,
    wirelessLight,
    wirelessMapping,
    wirelessTelemetry,
    wirelessBridge,
    wirelessSessions,
    wirelessQualityFaults,
  };
}
