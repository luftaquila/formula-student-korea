import { computed, onScopeDispose, ref } from "vue";
import { createLatestRequest } from "../../../../shared/browser/latest-request.js";

const PAGE_SIZE = 10;

export function useEmailHistory({ fetchEmails, fetchEmail, showError }) {
  const emailLogs = ref([]);
  const logLoading = ref(true);
  const logFilter = ref("");
  const logPage = ref(1);
  const logTotal = ref(0);
  const logTotalPages = computed(() => Math.max(1, Math.ceil(logTotal.value / PAGE_SIZE)));
  const selectedLog = ref(null);
  const list = createLatestRequest();
  const detail = createLatestRequest();

  function closeDetail() {
    detail.invalidate();
    selectedLog.value = null;
  }

  async function openLogDetail(log) {
    const current = detail.begin();
    const selected = () => current() && selectedLog.value?.id === log.id;
    selectedLog.value = log;
    try {
      const result = await fetchEmail(log.id);
      if (!selected()) return;
      if (result?.id !== log.id) throw new Error("메일 상세 정보가 일치하지 않습니다.");
      selectedLog.value = result;
    } catch (cause) {
      if (selected()) showError(cause.message);
    }
  }

  async function load(page = 1) {
    const current = list.begin();
    closeDetail();
    logPage.value = page;
    logLoading.value = true;
    const params = { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE };
    if (logFilter.value) params.status = logFilter.value;
    try {
      const data = await fetchEmails(params);
      if (!current()) return;
      emailLogs.value = data.rows;
      logTotal.value = data.total;
    } catch (cause) {
      if (!current()) return;
      emailLogs.value = [];
      logTotal.value = 0;
      showError(cause.message);
    } finally {
      if (current()) logLoading.value = false;
    }
  }

  onScopeDispose(() => {
    list.invalidate();
    detail.invalidate();
  });

  return {
    emailLogs, logLoading, logFilter, logPage, logTotal, logTotalPages,
    selectedLog, openLogDetail, closeDetail, load,
  };
}

export function formatTime(ts) {
  if (!ts) return "-";
  const d = new Date(ts);
  if (isNaN(d)) return ts;
  return d.toLocaleString("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
