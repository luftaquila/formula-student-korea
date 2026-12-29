<template>
  <div class="dashboard">
    <!-- Stats Cards -->
    <div class="stats-row">
      <div class="stat-card">
        <div class="stat-label">오늘 전송</div>
        <div class="stat-value">{{ stats.sent ?? '-' }}</div>
      </div>
      <div class="stat-card" :title="quota.error || ''">
        <div class="stat-label">잔량</div>
        <div class="stat-value" :class="{ 'stat-danger': quota.error }">{{ quota.error ? '!' : quota.remaining ?? '-' }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">누적 발송</div>
        <div class="stat-value stat-success">{{ stats.totalSent ?? '-' }}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">누적 오류</div>
        <div class="stat-value stat-danger">{{ stats.totalErrors ?? '-' }}</div>
      </div>
    </div>

    <EmailHistory ref="history" :recipient-display="recipientDisplay">
      <button v-if="isAdmin" class="btn btn-primary btn-sm" @click="showCompose = true">메일 전송</button>
    </EmailHistory>

    <!-- Config Cards -->
    <div v-if="isAdmin" class="config-row">
      <div class="card">
        <div class="card-header">
          <h3>이메일 설정</h3>
        </div>
        <div class="card-body">
          <div class="form-group form-group-inline">
            <label class="form-label">이메일 활성화</label>
            <label class="toggle-switch" title="이메일 전송 활성화/비활성화">
              <input type="checkbox" :checked="emailEnabled" @change="toggleEmailEnabled" />
              <span class="toggle-slider"></span>
            </label>
          </div>
          <div class="form-group">
            <label class="form-label">Brevo API Key</label>
            <input type="password" class="form-input" :placeholder="config.brevo_api_key ? '설정됨' : '미설정'" v-model="configEdit.brevo_api_key" autocomplete="off" />
          </div>
          <div class="form-group">
            <label class="form-label">발신자 이름</label>
            <input type="text" class="form-input" :placeholder="config.brevo_sender_name || '미설정'" v-model="configEdit.brevo_sender_name" />
          </div>
          <div class="form-group">
            <label class="form-label">발신자 이메일</label>
            <input type="email" class="form-input" :placeholder="config.brevo_sender_email || '미설정'" v-model="configEdit.brevo_sender_email" />
          </div>
          <div class="config-actions">
            <button class="btn btn-primary btn-sm" @click="saveBrevoConfig" :disabled="brevoSaving">저장</button>
            <button class="btn btn-ghost btn-sm" @click="showEmailTest = !showEmailTest">테스트</button>
            <button class="btn btn-danger btn-sm" @click="handleResetConfig('brevo')">초기화</button>
          </div>
          <div v-if="showEmailTest" class="test-row">
            <input type="email" class="form-input" v-model="emailTestRecipient" placeholder="수신자 이메일" />
            <button class="btn btn-primary btn-sm" @click="handleTestEmail" :disabled="emailTesting || !emailTestRecipient">
              {{ emailTesting ? '전송 중...' : '전송' }}
            </button>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><h3>SMS 설정</h3></div>
        <div class="card-body">
          <div class="form-group">
            <label class="form-label">Naver Cloud Access Key</label>
            <input type="password" class="form-input" :placeholder="config.naver_cloud_access_key ? '설정됨' : '미설정'" v-model="configEdit.naver_cloud_access_key" autocomplete="off" />
          </div>
          <div class="form-group">
            <label class="form-label">Naver Cloud Secret Key</label>
            <input type="password" class="form-input" :placeholder="config.naver_cloud_secret_key ? '설정됨' : '미설정'" v-model="configEdit.naver_cloud_secret_key" autocomplete="off" />
          </div>
          <div class="form-group">
            <label class="form-label">Naver Cloud SMS Service ID</label>
            <input type="text" class="form-input" :placeholder="config.naver_cloud_sms_service_id || '미설정'" v-model="configEdit.naver_cloud_sms_service_id" />
          </div>
          <div class="form-group">
            <label class="form-label">발신자 번호</label>
            <input type="text" class="form-input" :placeholder="config.phone_number_sms_sender || '미설정'" v-model="configEdit.phone_number_sms_sender" />
          </div>
          <div class="config-actions">
            <button class="btn btn-primary btn-sm" @click="saveSmsConfig" :disabled="smsSaving">저장</button>
            <button class="btn btn-ghost btn-sm" @click="showSmsTest = !showSmsTest">테스트</button>
            <button class="btn btn-danger btn-sm" @click="handleResetConfig('sms')">초기화</button>
          </div>
          <div v-if="showSmsTest" class="test-row">
            <input type="tel" class="form-input" v-model="smsTestRecipient" placeholder="수신자 전화번호" />
            <button class="btn btn-primary btn-sm" @click="handleTestSms" :disabled="smsTesting || !smsTestRecipient">
              {{ smsTesting ? '전송 중...' : '전송' }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Compose Modal -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="showCompose && isAdmin" class="modal-overlay" @click.self="!sending && (showCompose = false)" @keydown.esc="!sending && (showCompose = false)">
          <div class="modal-box compose-modal">
            <div class="modal-header">
              <span class="modal-title">메일 전송</span>
              <button class="modal-close" :disabled="sending" @click="showCompose = false">✕</button>
            </div>
            <fieldset class="modal-body compose-fields" :disabled="sending">
              <p v-if="feedback" class="send-feedback" role="alert">{{ feedback }}</p>
              <div class="form-group">
                <label class="form-label">제목</label>
                <input type="text" class="form-input" v-model="compose.subject" placeholder="메일 제목" />
              </div>

              <div class="form-group">
                <label class="form-label">수신자</label>
                <div class="recipient-controls">
                  <select v-model="roleFilter" class="form-select">
                    <option value="">전체 역할</option>
                    <option value="admin">Admin</option>
                    <option value="official">Official</option>
                    <option value="student">Student</option>
                  </select>
                  <select v-model="activeFilter" class="form-select">
                    <option value="active">활성 계정</option>
                    <option value="inactive">비활성 계정</option>
                    <option value="">전체 계정</option>
                  </select>
                  <button class="btn btn-ghost btn-sm" @click="toggleAllRecipients">
                    {{ allFilteredSelected ? '전체 해제' : '전체 선택' }}
                  </button>
                  <span class="recipient-count">{{ compose.recipients.size }}명 선택</span>
                </div>
                <div class="recipient-list" v-if="!recipientLoading">
                  <label v-for="user in filteredRecipients" :key="user.email" class="recipient-item" :class="{ 'recipient-inactive': !user.active }">
                    <input type="checkbox" :checked="compose.recipients.has(user.email)" @change="toggleRecipient(user.email)" />
                    <span class="recipient-left">
                      <span class="recipient-name">{{ user.realname || user.name }}</span>
                      <span class="recipient-email">({{ user.email }})</span>
                    </span>
                    <span class="badge" :class="roleBadgeClass(user.role)">{{ user.role }}</span>
                  </label>
                  <div v-if="filteredRecipients.length === 0" class="empty-text">해당 조건의 수신자가 없습니다.</div>
                </div>
                <div v-else class="loading-text">수신자 로딩 중...</div>
              </div>

              <div class="form-group">
                <label class="form-label">내용 (HTML)</label>
                <textarea class="form-input compose-body" v-model="compose.htmlContent" placeholder="메일 내용을 입력하세요" rows="10"></textarea>
              </div>
            </fieldset>
            <div class="modal-actions">
              <button class="btn btn-ghost" :disabled="sending" @click="showCompose = false">취소</button>
              <button class="btn btn-primary" @click="handleSend" :disabled="sending || !canSend">
                {{ sending ? '전송 중...' : '전송' }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup>
import EmailHistory from "../components/EmailHistory.vue";
import { ref, reactive, computed, onMounted, onScopeDispose, watch } from "vue";
import { createLatestRequest } from "@shared/browser/latest-request.js";
import { useEmailSend } from "../composables/useEmailSend.js";
import { useNotification } from "@shared/browser/useNotification.js";
import { fetchStats as apiFetchStats, fetchQuota as apiFetchQuota, sendEmail, fetchRecipients, fetchConfig as apiFetchConfig, updateConfig, testEmail as apiTestEmail, testSms as apiTestSms, resetConfig as apiResetConfig } from "../api.js";
import { isAdmin } from "@shared/browser/officialsStore.js";

const { success, error: showError } = useNotification();

// ── Stats ──
const stats = ref({ sent: null, errors: null });
const quota = ref({ remaining: null });

const statsRequests = createLatestRequest();
const configRequests = createLatestRequest();
onScopeDispose(() => {
  statsRequests.invalidate();
  configRequests.invalidate();
});

async function loadStats() {
  const current = statsRequests.begin();
  try {
    const [s, q] = await Promise.all([apiFetchStats(), apiFetchQuota()]);
    if (!current()) return;
    stats.value = s;
    quota.value = q;
  } catch { /* stats are non-critical */ }
}

const history = ref(null);

// ── Config ──
const config = ref({});
const configEdit = reactive({
  brevo_api_key: "",
  brevo_sender_name: "",
  brevo_sender_email: "",
  naver_cloud_access_key: "",
  naver_cloud_secret_key: "",
  naver_cloud_sms_service_id: "",
  phone_number_sms_sender: "",
});
const brevoSaving = ref(false);
const smsSaving = ref(false);

async function loadConfig() {
  try {
    const current = configRequests.begin();
    const result = await apiFetchConfig();
    if (current()) config.value = result;
  } catch { /* non-critical */ }
}

async function saveBrevoConfig() {
  brevoSaving.value = true;
  try {
    const configs = ["brevo_api_key", "brevo_sender_name", "brevo_sender_email"]
      .filter((k) => configEdit[k])
      .map((k) => ({ key: k, value: configEdit[k] }));
    if (configs.length === 0) return showError("변경할 값이 없습니다.");
    await updateConfig(configs);
    success("이메일 설정이 저장되었습니다.");
    for (const k of ["brevo_api_key", "brevo_sender_name", "brevo_sender_email"]) configEdit[k] = "";
    await Promise.all([loadConfig(), loadStats()]);
  } catch (e) {
    showError(e.message);
  } finally {
    brevoSaving.value = false;
  }
}

async function saveSmsConfig() {
  smsSaving.value = true;
  try {
    const configs = ["naver_cloud_access_key", "naver_cloud_secret_key", "naver_cloud_sms_service_id", "phone_number_sms_sender"]
      .filter((k) => configEdit[k])
      .map((k) => ({ key: k, value: configEdit[k] }));
    if (configs.length === 0) return showError("변경할 값이 없습니다.");
    await updateConfig(configs);
    success("SMS 설정이 저장되었습니다.");
    for (const k of ["naver_cloud_access_key", "naver_cloud_secret_key", "naver_cloud_sms_service_id", "phone_number_sms_sender"]) configEdit[k] = "";
    await loadConfig();
  } catch (e) {
    showError(e.message);
  } finally {
    smsSaving.value = false;
  }
}

// ── Test ──
const showEmailTest = ref(false);
const showSmsTest = ref(false);
const emailTestRecipient = ref("");
const smsTestRecipient = ref("");
const emailTesting = ref(false);
const smsTesting = ref(false);

async function handleTestEmail() {
  emailTesting.value = true;
  try {
    await apiTestEmail(emailTestRecipient.value);
    success("테스트 메일이 전송되었습니다.");
    showEmailTest.value = false;
    emailTestRecipient.value = "";
  } catch (e) {
    showError(e.message);
  } finally {
    emailTesting.value = false;
    loadStats();
  }
}

async function handleTestSms() {
  smsTesting.value = true;
  try {
    await apiTestSms(smsTestRecipient.value);
    success("테스트 SMS가 전송되었습니다.");
    showSmsTest.value = false;
    smsTestRecipient.value = "";
  } catch (e) {
    showError(e.message);
  } finally {
    smsTesting.value = false;
  }
}

// ── Email Toggle & Config Reset ──
const emailEnabled = computed(() => config.value.email_enabled !== "FALSE");

async function toggleEmailEnabled() {
  try {
    const newVal = emailEnabled.value ? "FALSE" : "TRUE";
    await updateConfig([{ key: "email_enabled", value: newVal }]);
    success(newVal === "TRUE" ? "이메일 전송이 활성화되었습니다." : "이메일 전송이 비활성화되었습니다.");
    await loadConfig();
  } catch (e) {
    showError(e.message);
  }
}

async function handleResetConfig(group) {
  const label = group === "brevo" ? "이메일" : "SMS";
  if (!confirm(`${label} 설정을 모두 초기화하시겠습니까?`)) return;
  try {
    await apiResetConfig(group);
    success(`${label} 설정이 초기화되었습니다.`);
    for (const k of Object.keys(configEdit)) {
      if (k.startsWith("brevo_") === (group === "brevo")) configEdit[k] = "";
    }
    await Promise.all([loadConfig(), loadStats()]);
  } catch (e) {
    showError(e.message);
  }
}

// ── Compose ──
const { showCompose, sending, feedback, compose, canSend, handleSend } = useEmailSend({
  isAdmin, sendEmail, success, showError,
  refresh: () => Promise.all([history.value?.reload(), loadStats()]),
});
const recipientLoading = ref(false);
const recipients = ref([]);
const roleFilter = ref("");
const activeFilter = ref("active");

const filteredRecipients = computed(() => {
  let list = recipients.value;
  if (roleFilter.value) list = list.filter((u) => u.role === roleFilter.value);
  if (activeFilter.value === "active") list = list.filter((u) => u.active);
  else if (activeFilter.value === "inactive") list = list.filter((u) => !u.active);
  return list;
});

const allFilteredSelected = computed(() => {
  return filteredRecipients.value.length > 0 && filteredRecipients.value.every((u) => compose.recipients.has(u.email));
});

function toggleRecipient(email) {
  const s = new Set(compose.recipients);
  if (s.has(email)) s.delete(email);
  else s.add(email);
  compose.recipients = s;
}

function toggleAllRecipients() {
  const s = new Set(compose.recipients);
  if (allFilteredSelected.value) {
    for (const u of filteredRecipients.value) s.delete(u.email);
  } else {
    for (const u of filteredRecipients.value) s.add(u.email);
  }
  compose.recipients = s;
}

async function loadRecipients() {
  if (recipientLoading.value || recipients.value.length) return;
  recipientLoading.value = true;
  try {
    recipients.value = await fetchRecipients();
  } catch {
    if (showCompose.value) showError("수신자 목록을 불러올 수 없습니다.");
  } finally {
    recipientLoading.value = false;
  }
}

watch(showCompose, open => {
  if (open) loadRecipients();
});

// ── Util ──
const ROLE_BADGE = { admin: "badge-danger", official: "badge-primary", student: "badge-success" };
function roleBadgeClass(role) { return ROLE_BADGE[role] || "badge-primary"; }

function recipientDisplay(email) {
  const user = recipients.value.find((u) => u.email === email);
  return user?.realname ? `${user.realname} (${email})` : email;
}

// ── Init ──
onMounted(() => {
  loadStats();
  loadRecipients();
  if (isAdmin.value) loadConfig();
});
</script>

<style scoped src="../styles/modal.css"></style>
<style scoped>
/* Stats */
.stats-row {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 1rem;
  margin-bottom: 1.5rem;
}

@media (min-width: 640px) {
  .stats-row {
    grid-template-columns: repeat(4, 1fr);
  }
}

.stat-card {
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 1rem;
}

.stat-label {
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.stat-value {
  font-size: 1.25rem;
  font-weight: 700;
  margin-top: 0.25rem;
}

.stat-success {
  color: var(--accent-success);
}

.stat-danger {
  color: var(--accent-danger);
}

/* Toggle Switch */
.toggle-switch {
  position: relative;
  display: inline-block;
  width: 40px;
  height: 22px;
  cursor: pointer;
  flex-shrink: 0;
}

.toggle-switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.toggle-slider {
  position: absolute;
  inset: 0;
  background-color: var(--border-color);
  border-radius: 11px;
  transition: background-color 0.2s;
}

.toggle-slider::before {
  content: "";
  position: absolute;
  height: 16px;
  width: 16px;
  left: 3px;
  bottom: 3px;
  background-color: #fff;
  border-radius: 50%;
  transition: transform 0.2s;
}

.toggle-switch input:checked + .toggle-slider {
  background-color: var(--accent-success);
}

.toggle-switch input:checked + .toggle-slider::before {
  transform: translateX(18px);
}

/* Config */
.config-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1rem;
  margin-top: 1.5rem;
}

.config-actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.test-row {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  margin-top: 0.75rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border-color);
}

.test-row .form-input {
  flex: 1;
  min-width: 0;
}

.test-row .btn {
  flex-shrink: 0;
}

.form-group {
  margin-bottom: 0.75rem;
}

.form-group-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.form-group-inline .form-label {
  margin-bottom: 0;
}

.form-label {
  display: block;
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 0.25rem;
}

/* Compose Modal */
.compose-modal {
  max-width: 640px;
  width: 90vw;
  max-height: 90vh;
  overflow-y: auto;
}

.recipient-controls {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
  flex-wrap: wrap;
}

.recipient-controls .form-select {
  padding: 0.375rem 0.625rem;
  font-size: 0.8125rem;
}

.recipient-count {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin-left: auto;
}

.recipient-list {
  max-height: 200px;
  overflow-y: auto;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 0.25rem;
}

.recipient-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.3125rem 0.5rem;
  border-radius: 4px;
  cursor: pointer;
  font-size: 0.8125rem;
}

.recipient-item:hover {
  background: var(--bg-hover);
}

.recipient-inactive {
  opacity: 0.5;
}

.recipient-left {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 0.375rem;
  overflow: hidden;
}

.recipient-name {
  font-weight: 500;
  white-space: nowrap;
}

.recipient-email {
  color: var(--text-tertiary);
  font-size: 0.75rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.compose-fields {
  border: 0;
  min-width: 0;
  margin: 0;
}
.send-feedback {
  color: var(--accent-warning);
  margin: 0 0 1rem;
}

.compose-body {
  min-height: 200px;
  resize: vertical;
  font-family: "JetBrains Mono", monospace;
  font-size: 0.875rem;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 1rem 1.25rem;
  border-top: 1px solid var(--border-color);
}

/* Responsive */
@media (max-width: 768px) {
  .config-row {
    grid-template-columns: 1fr;
  }

  .compose-modal {
    max-width: none;
    width: 100%;
    max-height: 100vh;
    border-radius: 0;
    margin: 0;
  }

  .modal-overlay:has(.compose-modal) {
    align-items: flex-end;
    padding: 0;
  }

  .recipient-left {
    flex-direction: column;
    gap: 0;
  }
}

@media (min-width: 769px) and (max-width: 1024px) {
  .config-row {
    grid-template-columns: 1fr;
  }
}
</style>
