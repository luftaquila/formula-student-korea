import { computed, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useAutoSavedRecord } from "./useAutoSavedRecord.js";
import { useLiveAttempt } from "./useLiveAttempt.js";
import { useEntryStore } from "../stores/entry";
import { useNotification } from "@shared/browser/useNotification.js";
import { normalizeRecordName } from "../../../lib/record-name.mjs";
import { EVENT_TYPE_BY_MODE } from "../../../lib/event-timing.mjs";

export function useMeasurement({ serial, wireless, mode, onSensor, clear, showSession }) {
  const eventType = () => EVENT_TYPE_BY_MODE[mode()];
  const { notyf } = useNotification();
  const entryStore = useEntryStore();
  const eventName = ref("다이나믹");
  const selectedTeam = ref(null);
  const entries = computed(() => entryStore.entries);
  const selectedEntry = computed(() => selectedTeam.value ? entryStore.getEntryByNum(selectedTeam.value) : null);
  const session = computed(() => serial.session);
  const isController = computed(() => !wireless || serial.isController);
  const lightReady = computed(() => wireless ? isController.value : serial.connected);
  const resetSubmitting = ref(false);
  const pendingStart = ref(null);
  const starting = computed(() => pendingStart.value !== null);
  const isLocked = computed(() => serial.green.active || starting.value || resetSubmitting.value);
  const selectionMatches = computed(() => {
    if (!wireless) return true;
    const s = session.value;
    const id = selectedEntry.value?.id;
    return id != null && (s?.team?.teamId ?? s?.team?.id) === id &&
      s.event_name === normalizeRecordName(eventName.value);
  });
  const attemptFinalized = ref(false);
  const activeLiveAttempt = ref(null);
  const measurementRunKey = ref(0);
  const saved = useAutoSavedRecord({ wireless: () => wireless, session: () => session.value });
  const liveAttempt = useLiveAttempt({
    enabled: () => !wireless, active: () => serial.green.active,
    eventType, eventName: () => eventName.value, team: () => selectedEntry.value,
  });
  let selectTimer = null;
  let selectionInFlight;
  let active = true;

  function activate() {
    active = true;
    // Wireless timing is authoritative on the server. Only the wired or
    // manual source needs a view callback to turn sensor edges into records.
    if (!wireless) serial.setMode(mode(), onSensor);
  }
  function deactivate() {
    active = false;
    pendingStart.value = null;
    clearTimeout(selectTimer);
  }
  onMounted(() => {
    activate();
    if (!entryStore.isLoaded) entryStore.loadEntries();
  });
  onActivated(activate);
  onDeactivated(deactivate);
  onUnmounted(deactivate);
  watch(mode, () => { if (active) activate(); });

  function clearMeasurement() {
    measurementRunKey.value++;
    attemptFinalized.value = false;
    activeLiveAttempt.value = null;
    clear();
  }

  // Red leaves the last run editable only while its selection is unchanged.
  if (!wireless) {
    watch([() => selectedEntry.value?.id, () => normalizeRecordName(eventName.value), mode], () => {
      saved.endRun();
      clearMeasurement();
    }, { flush: "sync" });
  }

  function stopLiveAttempt(attempt = activeLiveAttempt.value) {
    if (!attempt) return;
    liveAttempt.stop(attempt);
    if (activeLiveAttempt.value?.id === attempt.id) activeLiveAttempt.value = null;
  }

  watch(session, (s, previous) => {
    if (!wireless || !s) return;
    if (!isController.value) {
      eventName.value = s.event_name || "";
      selectedTeam.value = s.team?.num ?? null;
    }
    if (s.run_id !== previous?.run_id) {
      clearMeasurement();
      attemptFinalized.value = !!s.finished;
    } else if (previous?.saved_record_name && !s.saved_record_name) attemptFinalized.value = false;
    showSession(s);
  }, { immediate: true });

  function sendSelection() {
    const team = selectedEntry.value;
    const name = eventName.value.trim() || null;
    // START carries the selection, so only a SELECT already sent needs to finish.
    const send = () => {
      if (!active || !isController.value || isLocked.value) return;
      if (team?.id !== selectedEntry.value?.id || name !== (eventName.value.trim() || null)) return;
      return serial.selectEvent(team, name);
    };
    selectionInFlight = selectionInFlight ? selectionInFlight.then(send) : Promise.resolve(send());
  }

  // START replaces the debounced SELECT. If it never commits, the operator
  // still needs the displayed team selected for an untimed classification.
  async function restoreSelection() {
    if (selectionInFlight) await selectionInFlight;
    if (active && isController.value && !isLocked.value && !selectionMatches.value) sendSelection();
  }

  watch([eventName, selectedTeam], () => {
    clearTimeout(selectTimer);
    if (!wireless || !isController.value || isLocked.value || !active) return;
    selectTimer = setTimeout(sendSelection, 400);
  });

  async function handleGreen() {
    if (!lightReady.value || isLocked.value) return;
    const name = eventName.value.trim() || null;
    const team = selectedEntry.value;
    if (!name || !team) notyf.open({ type: "warning", message: "테스트 모드" });
    clearTimeout(selectTimer);
    if (!wireless) {
      clearMeasurement();
      saved.beginRun();
      return serial.sendGreen(team, name);
    }
    // SELECT can clear the previous run. Its result must not cancel this START.
    const request = Symbol();
    pendingStart.value = request;
    try {
      if (selectionInFlight) await selectionInFlight;
      if (pendingStart.value !== request) return;
      if (!isController.value || team?.id !== selectedEntry.value?.id || name !== (eventName.value.trim() || null)) {
        notyf.open({ type: "warning", message: "제어권 또는 선택이 변경되어 계측을 시작하지 않았습니다." });
        return;
      }
      const accepted = await serial.sendGreen(team, name);
      if (accepted === false && pendingStart.value === request) {
        pendingStart.value = null;
        void restoreSelection();
      }
    } finally {
      if (pendingStart.value === request) pendingStart.value = null;
    }
  }

  async function handleStop() {
    const interrupted = starting.value;
    pendingStart.value = null;
    const stopped = await serial.sendRed();
    if (stopped && interrupted) void restoreSelection();
    return stopped;
  }

  async function handleReset() {
    if (!isController.value || resetSubmitting.value) return;
    pendingStart.value = null;
    clearTimeout(selectTimer);
    if (!wireless) {
      clearMeasurement();
      saved.endRun();
      return serial.reset();
    }
    resetSubmitting.value = true;
    try { await serial.reset(); }
    finally { resetSubmitting.value = false; }
  }

  function handleStatusFinalize(finalized, attempt, key) {
    if (key !== measurementRunKey.value) return;
    attemptFinalized.value = finalized;
    if (finalized && attempt) stopLiveAttempt(attempt);
  }
  function forCurrentRun(apply) {
    return (data, key) => {
      if (key === measurementRunKey.value) apply(data);
    };
  }

  return reactive({
    eventType: computed(eventType), eventName, selectedTeam, entries, selectedEntry, session,
    lightReady, isLocked, isController, resetSubmitting, attemptFinalized, measurementRunKey,
    activeLiveAttempt, liveAttempt, stopLiveAttempt, starting, selectionMatches, handleGreen, handleStop, handleReset,
    recentRecord: saved.recentRecord, captureRecord: saved.captureRecord, getRunToken: saved.getRunToken,
    mergeRecord: saved.mergeRecord, clearRecord: saved.clearRecord,
    handleStatusRecord: forCurrentRun(saved.adoptRecord), handleStatusUpdate: forCurrentRun(saved.mergeRecord),
    handleStatusRemove: forCurrentRun(saved.clearRecord), handleStatusFinalize,
  });
}
