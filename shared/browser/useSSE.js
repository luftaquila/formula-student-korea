import { serviceUrls } from "./api-base.js";
import { isRef, ref, onMounted, onUnmounted, watch } from "vue";

export function createSSEConnection(endpointUrl, validateInit) {
  const connected = ref(false);
  let eventSource = null;
  let subscribers = 0;
  let retryDelay = 1000;
  const MAX_RETRY_DELAY = 30000;
  const pendingListeners = [];

  function listen(source, eventName, handler) {
    source.addEventListener(eventName, (event) => {
      if (eventSource !== source || (validateInit && !connected.value)) return;
      handler(event);
    });
  }

  function on(eventName, handler) {
    if (pendingListeners.some(l => l.eventName === eventName && l.handler === handler)) return;
    pendingListeners.push({ eventName, handler });
    if (eventSource) listen(eventSource, eventName, handler);
  }

  let reconnectTimer = null;

  function connect() {
    if (eventSource) return;

    const source = new EventSource(endpointUrl);
    eventSource = source;

    function ready() {
      if (eventSource !== source) return;
      connected.value = true;
      retryDelay = 1000;
    }

    function retry() {
      if (eventSource !== source) return;
      source.close();
      eventSource = null;
      connected.value = false;
      if (reconnectTimer) return;
      const delay = retryDelay + Math.random() * 1000;
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (subscribers > 0) connect();
      }, delay);
    }

    source.onerror = retry;
    if (validateInit) {
      source.addEventListener("init", (event) => {
        if (eventSource === source && validateInit(parseSSEData(event))) return ready();
        event.stopImmediatePropagation();
        retry();
      });
    } else {
      source.onopen = ready;
    }

    for (const { eventName, handler } of pendingListeners) {
      listen(source, eventName, handler);
    }
  }

  function disconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
      connected.value = false;
    }
  }

  function reconnect() {
    disconnect();
    if (subscribers > 0) connect();
  }

  function useSSE(enabled = true) {
    let subscribed = false;
    let stopEnabledWatch = null;

    function syncSubscription(shouldEnable) {
      if (shouldEnable && !subscribed) {
        subscribed = true;
        subscribers++;
        connect();
      } else if (!shouldEnable && subscribed) {
        subscribed = false;
        subscribers--;
        if (subscribers === 0) disconnect();
      }
    }

    onMounted(() => {
      syncSubscription(isRef(enabled) ? enabled.value : enabled);
      if (isRef(enabled)) stopEnabledWatch = watch(enabled, syncSubscription);
    });

    onUnmounted(() => {
      stopEnabledWatch?.();
      syncSubscription(false);
    });

    return { connected };
  }

  return { on, useSSE, connected, disconnect, reconnect };
}

export function createServiceSSE(basePath, eventPath = "/api/events", validateInit) {
  const conn = createSSEConnection(serviceUrls(basePath).url(eventPath), validateInit);
  const reconnected = ref(null);
  let initCount = 0;
  conn.on("init", () => {
    conn.connected.value = true;
    if (++initCount > 1) reconnected.value = Date.now();
  });
  return { ...conn, reconnected };
}

// SSE 프레임의 JSON 페이로드 파싱. 손상 프레임은 null — 리스너가 조기 반환한다.
export function parseSSEData(e) {
  try { return JSON.parse(e.data); } catch { return null; }
}
