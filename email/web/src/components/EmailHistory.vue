<script setup>
import { onMounted } from "vue";
import { useNotification } from "@shared/browser/useNotification.js";
import { fetchEmail, fetchEmails } from "../api.js";
import { useEmailHistory, formatTime } from "../composables/useEmailHistory.js";
import EmailDetail from "./EmailDetail.vue";

defineProps({ recipientDisplay: { type: Function, required: true } });
const { error: showError } = useNotification();
const {
  emailLogs, logLoading, logFilter, logPage, logTotal, logTotalPages,
  selectedLog, openLogDetail, closeDetail, load,
} = useEmailHistory({ fetchEmail, fetchEmails, showError });

onMounted(() => load());
defineExpose({ reload: () => load() });
</script>

<template>
  <div class="card">
    <div class="card-header">
      <h3>전송 기록</h3>
      <div class="card-header-actions">
        <slot />
        <select v-model="logFilter" class="form-select" @change="load()">
          <option value="">전체 상태</option>
          <option value="sent">성공</option>
          <option value="error">오류</option>
        </select>
      </div>
    </div>
    <div class="card-body">
      <div v-if="logLoading" class="loading-text">로딩 중...</div>
      <div v-else class="table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th class="col-time">시간</th>
              <th class="col-subject">제목</th>
              <th class="col-shrink">수신자</th>
              <th class="col-shrink">출처</th>
              <th class="col-shrink">상태</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="emailLogs.length === 0">
              <td colspan="5" class="empty-text">전송 기록이 없습니다.</td>
            </tr>
            <tr v-for="log in emailLogs" :key="log.id" class="row-clickable" @click="openLogDetail(log)">
              <td class="col-time">{{ formatTime(log.sent_at) }}</td>
              <td class="col-subject">{{ log.subject }}</td>
              <td class="col-shrink">{{ recipientDisplay(log.recipient) }}</td>
              <td class="col-shrink"><span class="badge badge-primary">{{ log.source }}</span></td>
              <td class="col-shrink">
                <span class="badge" :class="log.status === 'sent' ? 'badge-success' : 'badge-danger'">
                  {{ log.status === 'sent' ? '성공' : '오류' }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="!logLoading && logTotal > 0" class="pagination">
        <button type="button" class="btn btn-ghost btn-sm" :disabled="logPage <= 1" @click="load(logPage - 1)">이전</button>
        <span class="page-info">{{ logPage }} / {{ logTotalPages }} ({{ logTotal }}건)</span>
        <button type="button" class="btn btn-ghost btn-sm" :disabled="logPage >= logTotalPages" @click="load(logPage + 1)">다음</button>
      </div>
    </div>
  </div>
  <EmailDetail
    :selected-log="selectedLog"
    :recipient="selectedLog ? recipientDisplay(selectedLog.recipient) : ''"
    @close="closeDetail"
  />
</template>

<style scoped>
.card-header-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

/* Table */
.table-wrapper {
  overflow-x: auto;
}

.data-table {
  min-width: 640px;
}

.col-time {
  width: 1%;
  white-space: nowrap;
}

.col-subject {
  white-space: nowrap;
}

.col-shrink {
  width: 1%;
  white-space: nowrap;
}

.row-clickable {
  cursor: pointer;
}

.row-clickable:hover {
  background: var(--bg-hover);
}

/* Pagination */
.pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  padding: 1rem 0 0;
}

.page-info {
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.card-header-actions .form-select {
  padding: 0.375rem 0.625rem;
  font-size: 0.8125rem;
}

@media (max-width: 768px) {
  .card-header-actions {
    width: 100%;
  }
  .card-header-actions :slotted(.btn) {
    flex: 1;
  }
}
</style>
