import { ref, onScopeDispose } from "vue";

export function useStopwatches(isReadOnly) {
  // 스톱워치는 검차 편의를 위한 로컬 도구이며 답변으로 저장하지 않는다.
  const stopwatchStates = ref({});
  const stopwatchNow = ref(Date.now());
  let stopwatchInterval = null;

  function getStopwatchState(itemId) {
    return stopwatchStates.value[itemId] || { elapsedMs: 0, startedAt: null };
  }

  function getStopwatchElapsed(itemId) {
    const state = getStopwatchState(itemId);
    return state.elapsedMs + (state.startedAt !== null ? Math.max(0, stopwatchNow.value - state.startedAt) : 0);
  }

  function isStopwatchRunning(itemId) {
    return getStopwatchState(itemId).startedAt !== null;
  }

  function syncStopwatchInterval() {
    const hasRunningStopwatch = Object.values(stopwatchStates.value).some(state => state.startedAt !== null);
    if (hasRunningStopwatch && stopwatchInterval === null) {
      stopwatchInterval = setInterval(() => {
        stopwatchNow.value = Date.now();
      }, 10);
    } else if (!hasRunningStopwatch && stopwatchInterval !== null) {
      clearInterval(stopwatchInterval);
      stopwatchInterval = null;
    }
  }

  function toggleStopwatch(itemId) {
    if (isReadOnly.value) return;
    const now = Date.now();
    const state = getStopwatchState(itemId);
    stopwatchNow.value = now;
    stopwatchStates.value = {
      ...stopwatchStates.value,
      [itemId]: state.startedAt === null
        ? { elapsedMs: state.elapsedMs, startedAt: now }
        : { elapsedMs: state.elapsedMs + Math.max(0, now - state.startedAt), startedAt: null },
    };
    syncStopwatchInterval();
  }

  function resetStopwatch(itemId) {
    if (isReadOnly.value) return;
    stopwatchNow.value = Date.now();
    stopwatchStates.value = {
      ...stopwatchStates.value,
      [itemId]: { elapsedMs: 0, startedAt: null },
    };
    syncStopwatchInterval();
  }

  onScopeDispose(() => clearInterval(stopwatchInterval));
  return { getStopwatchElapsed, isStopwatchRunning, toggleStopwatch, resetStopwatch };
}
