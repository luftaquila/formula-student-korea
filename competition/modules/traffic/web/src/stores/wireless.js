import { normalizeRecordName } from "../../../lib/record-name.mjs";
import { createWirelessEventBuffer } from "@lib/wireless-event-buffer.mjs";
import { defineStore } from "pinia";
import { ref, reactive, computed, watch, onScopeDispose } from "vue";
import { createWirelessBridge } from "../composables/wirelessBridge.js";
import { useNotification } from "@shared/browser/useNotification.js";
import { msToClockStr } from "./serial";
import {
  ingestWireless,
  reportWirelessClock,
  reportBridgeOffline,
  putWirelessDebounce,
  armWirelessEvent,
  claimWirelessLease,
  releaseWirelessLease,
  fetchServerTime,
  selectWirelessEvent,
  statusWirelessEvent,
} from "../composables/useApi";
import {
  wirelessLight,
  wirelessMapping,
  wirelessTelemetry,
  wirelessBridge,
  wirelessSessions,
  onWirelessEvent,
  onWirelessCommand,
  applyWirelessSession,
} from "../composables/useSSE";
import { acceptSensorTick } from "../composables/sensorDebounce";
import {
  EVENT_TYPE_BY_MODE as EVENT_TYPE, MODE_BY_EVENT_TYPE, WIRELESS_REQUIRED_ROLES,
  roleToSensor, ruleFor, shouldLatchStart, shouldIgnore, lapTime,
} from "@lib/event-timing.mjs";
import {
  applyResetMarker,
  createResetMarker,
  resetMarkerResolved,
} from "@lib/wireless-reset.mjs";

import { MASTER_TICKS_PER_MS, healthyCapture } from "@lib/wireless-protocol.mjs";

const TICKS_PER_MS = Number(MASTER_TICKS_PER_MS);
const DEFAULT_DEBOUNCE_MS = 300;
const WIRELESS_EVENTS = Object.keys(EVENT_TYPE);
// Keep fractional milliseconds until an interval is complete. Rounding absolute
// endpoints independently can move a single interval by a full millisecond.
const tickToMs = (t) => Number(t || 0) / TICKS_PER_MS;

function makeSlot() {
  return {
    green: { active: false, tick: null, timestamp: null },
    start: { tick: null, timestamp: null, serverMs: null },
    records: [],
    clockDisplay: "00:00.000",
    clockRAF: null,
    lastSensorTrigger: {},
    light: "grey",
  };
}

export const useWirelessStore = defineStore("wireless", () => {
  const { notyf } = useNotification();

  const serialConnected = ref(false);
  const bridgeIsSelf = computed(() => serialConnected.value);
  const role = computed(() => serialConnected.value ? "bridge" : "client");

  // 경기별 타이밍 상태(유선 serial store의 flat 상태를 경기별로 namespace)
  const timing = reactive({});
  for (const k of WIRELESS_EVENTS) timing[k] = makeSlot();
  const appliedRunIds = new Map();

  // SSE 실시간 상태
  const light = wirelessLight;
  const mapping = wirelessMapping;
  const telemetry = wirelessTelemetry;
  const bridge = wirelessBridge;
  const sessions = wirelessSessions; // event_type -> 세션(arm/결과/lease) — 서버 권위
  // RESET 응답 뒤 늦은 이전 런 SSE가 화면을 되살리지 않도록 새 런까지 유지한다.
  const resetMarkers = reactive(new Map());

  function effectiveSessionFor(mode) {
    const eventType = EVENT_TYPE[mode];
    const resetApplied = applyResetMarker(
      sessions.value?.[eventType] || null,
      resetMarkers.get(eventType),
    );
    return resetApplied;
  }

  function reconcileResetMarkers() {
    for (const [eventType, marker] of resetMarkers) {
      if (resetMarkerResolved(marker, sessions.value?.[eventType])) {
        resetMarkers.delete(eventType);
      }
    }
  }

  // 센서 디바운스 창(ms). 서버(wireless_light)에 저장돼 wireless:light로 공유. 기본 300ms.
  const debounceMs = computed(() => {
    const v = light.value?.debounce_ms;
    return Number.isFinite(v) ? v : DEFAULT_DEBOUNCE_MS;
  });
  async function setDebounceMs(ms) {
    try { await putWirelessDebounce(ms); }
    catch (e) { notyf.error(e.message); }
  }

  function lightColorFor(mode) { return timing[mode].light; }

  // controller 식별자는 email#sessionId(같은 계정의 다른 탭 구분용). 표시는 email만.
  const controllerLabel = (c) => (c ? String(c).split("#")[0] : c);
  // 경기별 세션의 controller(lease 보유자). 표시용(세션 접미 #sid 제거).
  function controllerFor(mode) {
    return controllerLabel(sessions.value?.[EVENT_TYPE[mode]]?.controller) || null;
  }

  // 공유 클럭: 서버 시각과 내 시계의 오프셋(ms). 출발이벤트 server_time을 이 오프셋으로 보정해
  // 전 클라가 동일한 경과시간을 표시한다(표시용; 기록값은 master-tick으로 정확).
  let serverOffsetMs = 0;
  async function syncServerTime() {
    try {
      const t0 = Date.now();
      const { now } = await fetchServerTime();
      const t1 = Date.now();
      if (Number.isFinite(now)) serverOffsetMs = now - (t0 + t1) / 2;
    } catch { /* 이전 오프셋 유지 */ }
  }
  syncServerTime();
  // 서버 보정 현재시각(ms). last_seen 등 서버 시계 기준 값과의 경과를 계산할 때 사용 —
  // 클라 벽시계를 그대로 쓰면 PC 시계 오차만큼 진단(나이·링크상태)이 틀어진다.
  function serverNow() { return Date.now() + serverOffsetMs; }

  /* ── 클럭 ──────────────────────────────────────────────────────── */
  function startClock(slot) {
    stopClock(slot);
    const tick = () => {
      if (slot.start.serverMs != null) {
        slot.clockDisplay = msToClockStr(Date.now() + serverOffsetMs - slot.start.serverMs);
      } else if (slot.start.timestamp) {
        slot.clockDisplay = msToClockStr(Date.now() - slot.start.timestamp.getTime());
      }
      slot.clockRAF = requestAnimationFrame(tick);
    };
    slot.clockRAF = requestAnimationFrame(tick);
  }
  function stopClock(slot) {
    if (slot.clockRAF) { cancelAnimationFrame(slot.clockRAF); slot.clockRAF = null; }
  }

  /* ── green 적용 ──────────────────────────────────────────────────── */
  function activateGreen(mode, greenTickMs) {
    const slot = timing[mode];
    slot.green = { active: true, tick: greenTickMs, timestamp: new Date() };
    slot.clockDisplay = "00:00.000";
    slot.records = [];
    slot.start = { tick: null, timestamp: null, serverMs: null };
    slot.lastSensorTrigger = {};
    // green = arm일 뿐 t0가 아니다. 전 경기 t0는 출발 센서(routeSensor에서 래치).
  }
  function deactivateGreen(mode) {
    const slot = timing[mode];
    slot.green.active = false;
    stopClock(slot);
  }

  function clearTiming(mode) {
    const slot = timing[mode];
    stopClock(slot);
    slot.clockDisplay = "00:00.000";
    slot.records = [];
    slot.start = { tick: null, timestamp: null, serverMs: null };
    slot.lastSensorTrigger = {};
  }

  const eventBuffer = createWirelessEventBuffer();
  function applySession(s) {
    if (!s) return;
    const mode = MODE_BY_EVENT_TYPE[s.event_type];
    if (!mode || !timing[mode]) return;
    const slot = timing[mode];
    const previousRunId = appliedRunIds.get(mode);
    const runId = s.run_id ?? null;
    const resetCompleted = previousRunId != null && runId == null;
    appliedRunIds.set(mode, runId);
    slot.light = s.armed ? "green" : s.run_id ? "red" : "grey";
    if (s.armed) {
      const gt = tickToMs(s.start_tick);
      if (!slot.green.active || slot.green.tick !== gt || previousRunId !== runId) activateGreen(mode, gt);
      eventBuffer.replay(s, ev => routeWirelessEvent(ev, s.event_type));
      if (s.finished) { stopClock(slot); if (s.result != null) slot.clockDisplay = msToClockStr(s.result); }
    } else {
      deactivateGreen(mode);
      if (resetCompleted) clearTiming(mode);
    }
  }
  function applyAllSessions() {
    reconcileResetMarkers();
    for (const mode of WIRELESS_EVENTS) applySession(effectiveSessionFor(mode));
  }
  watch(sessions, applyAllSessions, { deep: true });
  applyAllSessions();

  /* ── 센서 라우팅(serial.handleSensorReport와 동일 순서) ───────────── */
  // 디바운스(tick 기준): 한 통과의 다중 엣지(바운스, ~30~150ms)를 접는다. 벽시계가 아니라
  // 이벤트 캡처 시각(tick)으로 비교하므로 버퍼링·지연·재전송·백필로 도착이 흩어져도 안전.
  function routeSensor(mode, sensor, tick, nowMs, serverMs) {
    const slot = timing[mode];
    if (!slot.green.active) return;
    if (!acceptSensorTick(slot.lastSensorTrigger, sensor, tick, debounceMs.value)) return;

    // 출발 센서에서 t0 래치(accel/autocross/skidpad 모두 센서 1). green은 arm일 뿐.
    const rule = ruleFor(mode);
    if (shouldLatchStart(rule, sensor, !!slot.start.timestamp)) {
      slot.start.tick = tick;
      slot.start.timestamp = new Date(nowMs);
      slot.start.serverMs = serverMs ?? null; // 공유 클럭 앵커(출발이벤트 서버 시각)
      startClock(slot);
    }
    if (shouldIgnore(rule, sensor)) return;
    const time = lapTime(tick, slot.start.tick, slot.green.tick);
    slot.records.push({ sensor, tick, time, timestamp: new Date(nowMs) });
  }

  function handleWirelessEvent(ev) {
    if (!healthyCapture(ev)) return;
    eventBuffer.add(ev);
    // Apply the session synchronously: Vue's watcher may still be queued when
    // the next SSE edge arrives. Replay only after activateGreen has run.
    applyAllSessions();
  }
  function routeWirelessEvent(ev, eventType) {
    const tick = tickToMs(ev.master_tick);
    const node = String(ev.node_id);
    const nowMs = Date.now();
    // server_time은 UTC(strftime 'now', tz 마커 없음) → Z 부착해 UTC로 파싱. 전 클라 동일 기준.
    const st = ev.server_time;
    const serverMs = st ? Date.parse(st.endsWith("Z") ? st : st + "Z") : null;
    for (const row of mapping.value) {
      if (row.node_id !== node || row.enabled === 0 || row.event_type !== eventType) continue;
      const mode = MODE_BY_EVENT_TYPE[row.event_type];
      if (!mode) continue;
      routeSensor(mode, roleToSensor(mode, row.role), tick, nowMs, Number.isFinite(serverMs) ? serverMs : null);
    }
  }
  const serial = createWirelessBridge({
    ingest: ingestWireless,
    reportClock: reportWirelessClock,
    offline: reportBridgeOffline,
    occupied: () => bridge.value.online,
    setConnected(value) { serialConnected.value = value; },
    error: message => notyf.error(message),
  });
  const stopEvents = onWirelessEvent(handleWirelessEvent);
  const stopCommands = onWirelessCommand(serial.command);
  async function openSerial() {
    const opened = await serial.open();
    if (opened) notyf.success("마스터 연결 완료");
    return opened;
  }
  const closeSerial = serial.close;
  onScopeDispose(() => {
    stopEvents();
    stopCommands();
    clearInterval(leaseTimer);
    myLeases.clear();
    for (const slot of Object.values(timing)) stopClock(slot);
    void closeSerial();
  });

  /* ── 경기 제어 (lease 보유자) ─────────────────────────────────────── */
  // 내가 점유한 경기(EVENT_TYPE 값). heartbeat 대상. 보유자만 제어 가능.
  const myLeases = reactive(new Set());
  const myActor = ref(null); // claim 응답에서 학습한 내 식별자(이메일).
  // 제어권 판정은 **서버 세션의 controller** 기준 — wireless:session 브로드캐스트로 즉시 반영되어
  // 서버가 lease를 회수/만료하면 UI가 바로 풀린다(로컬 staleness 제거).
  function holdsLease(mode) {
    const s = sessions.value?.[EVENT_TYPE[mode]];
    return !!myActor.value && !!s && s.controller === myActor.value;
  }
  function requireControl(mode) {
    if (!holdsLease(mode)) { notyf.error("먼저 제어권을 잡으세요(제어 버튼)."); return false; }
    return true;
  }
  let leaseTimer = null;
  function dropLease(et) {
    myLeases.delete(et);
    if (!myLeases.size) {
      clearInterval(leaseTimer);
      leaseTimer = null;
    }
  }
  watch(sessions, latest => {
    for (const et of myLeases) {
      if (latest[et]?.controller !== myActor.value) dropLease(et);
    }
  }, { deep: true });
  function ensureLeaseHeartbeat() {
    if (leaseTimer || myLeases.size === 0) return;
    // TTL 30s → 12s마다 갱신. 갱신 실패(만료 후 타인 점유 등)면 그 경기 점유 해제.
    leaseTimer = setInterval(async () => {
      for (const et of [...myLeases]) {
        if (!myLeases.has(et)) continue;
        try { await claimWirelessLease(et); }
        catch { dropLease(et); notyf.error(`제어권 상실: ${et}`); }
      }
    }, 12000);
  }
  // 마스터(브리지) 미연결 경고: 오프라인이면 센서 이벤트가 수신되지 않아 기록이 되지 않는다.
  function warnIfMasterOffline() {
    if (!bridge.value?.online) {
      notyf.open({ type: "warning", message: "마스터 연결 안 됨" });
    }
  }
  async function claimLease(mode) {
    warnIfMasterOffline();
    const et = EVENT_TYPE[mode];
    try {
      const s = await claimWirelessLease(et);
      if (!s?.controller) return;
      myActor.value = s.controller;
      applyWirelessSession(s);
      if (!holdsLease(mode)) return;
      myLeases.add(et);
      ensureLeaseHeartbeat();
    } catch (e) { notyf.error(e.message); }
  }
  async function releaseLease(mode) {
    const et = EVENT_TYPE[mode];
    dropLease(et);
    // 진행 중인 계측은 다음 제어자에게 같은 팀과 이벤트로 인계한다.
    if (!effectiveSessionFor(mode)?.armed) {
      try { await selectWirelessEvent({ event_type: et, team: null, event_name: null }); }
      catch { /* ignore */ }
    }
    try { await releaseWirelessLease(et); }
    catch { /* ignore */ }
  }
  // 강제 가로채기: 현재 점유를 회수(서버는 admin 허용)한 뒤 내가 claim. 멈춘 탭이 lease를 쥔 경우.
  async function takeoverLease(mode) {
    const et = EVENT_TYPE[mode];
    try {
      await releaseWirelessLease(et);
      await claimLease(mode);
    } catch (e) { notyf.error(e.message); }
  }
  // 경기별 필요 역할(센서). 미할당 역할이 있으면 그 구간은 기록되지 않는다.
  const ROLE_LABEL = { start: "출발", finish: "도착" };
  function missingRoles(mode) {
    const type = EVENT_TYPE[mode];
    const have = new Set(
      mapping.value.filter((m) => m.enabled !== 0 && m.event_type === type).map((m) => m.role),
    );
    return (WIRELESS_REQUIRED_ROLES[type] || []).filter((r) => !have.has(r));
  }

  async function armAction(mode, action) {
    const eventType = EVENT_TYPE[mode];
    const requestedSession = sessions.value?.[eventType];
    const requestedRunId = action === "reset" ? requestedSession?.run_id ?? null : null;
    try {
      const result = await armWirelessEvent({ event_type: eventType, action });
      if (action === "reset") {
        const marker = createResetMarker(sessions.value?.[eventType], result, requestedRunId);
        if (marker) {
          resetMarkers.set(eventType, marker);
          // Map 변경은 sessions watcher를 실행하지 않으므로 응답으로 확정된 완료 상태를
          // 즉시 타이밍 슬롯에도 적용한다. 화면의 session computed도 같은 Map을 추적한다.
          applySession(effectiveSessionFor(mode));
        }
      }
      if (sessions.value?.[eventType] === requestedSession) applyWirelessSession(result);
      applyAllSessions();
      return true;
    } catch (e) {
      notyf.error(e.message);
      return false;
    }
  }
  async function greenFor(mode, team = null, eventName = null) {
    if (!requireControl(mode)) return false;
    warnIfMasterOffline();
    const missing = missingRoles(mode);
    if (missing.length) {
      notyf.open({ type: "warning", message: `센서 미할당: ${missing.map((r) => ROLE_LABEL[r] || r).join(", ")}` });
    }
    // The server obtains a fresh master capture before opening the run.
    // team·event_name을 arm 본문에 실어 bind-at-arm: /select POST와의 도착 순서 레이스와
    // 무관하게 서버가 arm 시점 귀속을 고정한다(서버 엔진이 run.bound로 사용).
    const before = sessions.value?.[EVENT_TYPE[mode]];
    try {
      const session = await armWirelessEvent({ event_type: EVENT_TYPE[mode], action: "start", team: team || null, event_name: eventName || null });
      if (sessions.value?.[EVENT_TYPE[mode]] === before) applyWirelessSession(session);
      applyAllSessions();
      return true;
    } catch (e) {
      notyf.error(e.message);
      return false;
    }
  }
  function redFor(mode) {
    if (!requireControl(mode)) return false;
    return armAction(mode, "stop");
  }
  function offFor(mode) {
    if (!requireControl(mode)) return false;
    return armAction(mode, "stop");
  }
  async function resetFor(mode) {
    if (!holdsLease(mode)) return false;
    return armAction(mode, "reset");
  }

  /* ── 유선 이벤트 뷰 재사용 facade (경기별) ───────────────────────── */
  function sourceFor(mode) {
    const slot = timing[mode];
    return {
      get connected() { return bridgeIsSelf.value; },
      get manualMode() { return false; },
      // 제어권: lease 보유자만 제어. 관찰자(미보유)는 read-only.
      get isController() { return holdsLease(mode); },
      get controller() { return controllerLabel(sessions.value?.[EVENT_TYPE[mode]]?.controller) || null; },
      // 경기 세션(서버 권위 선택·arm). 관찰자 뷰가 컨트롤러의 팀·이벤트명을 미러하는 데 사용.
      get session() { return effectiveSessionFor(mode); },
      get green() { return slot.green; },
      get records() { return slot.records; },
      get clockDisplay() { return slot.clockDisplay; },
      get lightColor() { return lightColorFor(mode); },
      claimLease: () => claimLease(mode),
      releaseLease: () => releaseLease(mode),
      takeoverLease: () => takeoverLease(mode),
      sendGreen: (team, eventName) => greenFor(mode, team, eventName),
      sendRed: () => redFor(mode),
      sendOff: () => offFor(mode),
      reset: () => resetFor(mode),
      // 선택(팀·이벤트명) 공유 — lease 보유자만. 서버 기록 엔진이 이 값으로 귀속.
      selectEvent: (team, eventName) => {
        if (!holdsLease(mode)) return;
        return selectWirelessEvent({ event_type: EVENT_TYPE[mode], team: team || null, event_name: eventName || null })
          .then(applyWirelessSession)
          .catch(error => notyf.error(error.message));
      },
      // 판정은 서버가 저장한다(세션 선택 정보로 귀속).
      setStatus: (status, teamId, eventName) => statusWirelessEvent({
        event_type: EVENT_TYPE[mode], status,
        expectedRunId: effectiveSessionFor(mode)?.run_id ?? null,
        expectedTeamId: teamId,
        expectedEventName: normalizeRecordName(eventName),
      }),
    };
  }

  return {
    role, bridgeIsSelf, serialConnected,
    timing, light, mapping, telemetry, bridge, sessions,
    lightColorFor, controllerFor,
    sourceFor,
    claimLease, releaseLease,
    debounceMs, setDebounceMs,
    openSerial, closeSerial,
    serverNow,
    EVENT_TYPE, WIRELESS_EVENTS,
  };
});
