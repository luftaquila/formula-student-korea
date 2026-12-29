<script setup>
import { computed, onMounted, onBeforeUnmount } from "vue";
import { formatTime } from "../composables/useEmailHistory.js";

const props = defineProps({ selectedLog: Object, recipient: String });
const emit = defineEmits(["close"]);
function onEscape(event) {
  if (props.selectedLog && event.key === "Escape") emit("close");
}
onMounted(() => window.addEventListener("keydown", onEscape));
onBeforeUnmount(() => window.removeEventListener("keydown", onEscape));

const EMAIL_PREVIEW_CSP = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
const selectedLogSrcdoc = computed(() => {
  const html = props.selectedLog?.html_content;
  if (!html) return "";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${EMAIL_PREVIEW_CSP}"><style>body{margin:12px;font:14px system-ui,sans-serif;color:#111;word-break:break-word;}</style>${html}`;
});
</script>

<template>
  <!-- Log Detail Modal -->
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="selectedLog" class="modal-overlay" @click.self="emit('close')">
        <div class="modal-box" role="dialog" aria-modal="true" aria-label="전송 상세">
          <div class="modal-header">
            <span class="modal-title">전송 상세</span>
            <button class="modal-close" @click="emit('close')">✕</button>
          </div>
          <div class="modal-body">
            <div class="modal-row">
              <span class="modal-label">시간</span>
              <span class="modal-value">{{ formatTime(selectedLog.sent_at) }}</span>
            </div>
            <div class="modal-row">
              <span class="modal-label">제목</span>
              <span class="modal-value">{{ selectedLog.subject }}</span>
            </div>
            <div class="modal-row">
              <span class="modal-label">수신자</span>
              <span class="modal-value">{{ recipient }}</span>
            </div>
            <div class="modal-row">
              <span class="modal-label">출처</span>
              <span class="modal-value"><span class="badge badge-primary">{{ selectedLog.source }}</span></span>
            </div>
            <div class="modal-row">
              <span class="modal-label">상태</span>
              <span class="modal-value">
                <span class="badge" :class="selectedLog.status === 'sent' ? 'badge-success' : 'badge-danger'">
                  {{ selectedLog.status === 'sent' ? '성공' : '오류' }}
                </span>
              </span>
            </div>
            <div v-if="selectedLog.message_id" class="modal-row">
              <span class="modal-label">Message ID</span>
              <span class="modal-value mono">{{ selectedLog.message_id }}</span>
            </div>
            <div v-if="selectedLog.error" class="modal-row">
              <span class="modal-label">오류</span>
              <span class="modal-value text-danger">{{ selectedLog.error }}</span>
            </div>
            <div v-if="selectedLog.html_content" class="modal-row modal-row-content">
              <span class="modal-label">내용</span>
              <iframe class="modal-value email-content-frame" :srcdoc="selectedLogSrcdoc" sandbox="" title="메일 내용"></iframe>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped src="../styles/modal.css"></style>
<style scoped>
.text-danger {
  color: var(--accent-danger);
}

.modal-row {
  display: flex;
  gap: 0.75rem;
  padding: 0.375rem 0;
  font-size: 0.875rem;
}

.modal-label {
  flex-shrink: 0;
  width: 80px;
  color: var(--text-secondary);
  font-weight: 500;
}

.modal-value {
  word-break: break-all;
}

.modal-row-content {
  flex-direction: column;
  gap: 0.5rem;
}

.modal-row-content .modal-label {
  width: auto;
}

.email-content-frame {
  width: 100%;
  min-height: 300px;
  max-height: 300px;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-primary);
}

.mono {
  font-family: "JetBrains Mono", monospace;
  font-size: 0.8125rem;
}
</style>
