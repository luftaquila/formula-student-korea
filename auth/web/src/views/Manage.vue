<script setup>
import { ref, onMounted, onUnmounted, computed } from "vue";
import { useNotification } from "@shared/browser/useNotification.js";
import { formatPhone } from "@shared/common/format-phone.js";
import { parseDbTimestamp } from "@shared/common/parse-timestamp.js";
import { enabledDeviceScopes } from "@shared/common/access-control.js";
import { site } from "@shared/browser/site.js";
import { createLatestRequest } from "@shared/browser/latest-request.js";
import { useAccountTable } from "../useAccountTable.js";
import { adminRequest } from "../admin-api.js";
import { importSummary, parseUsers, serializeUsers } from "../user-csv.js";
import { useAccessEditor } from "../useAccessEditor.js";
import { useOpsContacts } from "../useOpsContacts.js";
import AccessDialog from "../AccessDialog.vue";

// Kiosk tablets exist only for the queues this deployment enables.
const hasDeviceScopes = enabledDeviceScopes(site.features).length > 0;

const { notyf } = useNotification();

const applyUrl = `${window.location.origin}${import.meta.env.PROD ? "/auth/apply" : "/apply"}`;

async function copyApplyUrl() {
  try {
    await navigator.clipboard.writeText(applyUrl);
    notyf.success("신청자 URL을 복사했습니다.");
  } catch {
    notyf.error("복사하지 못했습니다.");
  }
}

const users = ref([]);
const loading = ref(true);
const newEmail = ref("");
const newRole = ref("official");

const {
  opsOrderSaving, opsDragUserId, startOpsDrag, opsFilteredUsers, opsDisplayUsers,
  editingOpsDescriptionId, handleOpsDescriptionChange, fetchOpsDisplay, setDisplayed,
  opsDropdownOpen, opsDropdownSearch, opsDropdownStyle, openOpsDropdown, closeOpsDropdown,
} = useOpsContacts({ users, notyf });

function formatTimestamp(value) {
  const d = parseDbTimestamp(value);
  return d ? d.toLocaleString("ko-KR") : "-";
}

function formatAccountIdentity(user) {
  const accountName = String(user.name || "").trim();
  return accountName ? `${user.email} (${accountName})` : user.email;
}

const list = createLatestRequest();
onUnmounted(list.invalidate);

async function fetchUsers({ showLoading = false, keepSelection = false } = {}) {
  const current = list.begin();
  if (showLoading) loading.value = true;
  try {
    const rows = await adminRequest("/users");
    if (!current()) return;
    users.value = rows;
    selectedIds.value = keepSelection
      ? new Set(rows.filter(row => selectedIds.value.has(row.id)).map(row => row.id))
      : new Set();
    await fetchOpsDisplay();
  } catch (error) {
    if (current()) notyf.error(error.message);
  } finally {
    if (current()) loading.value = false;
  }
}

async function addUser() {
  if (!newEmail.value.trim()) {
    notyf.error("이메일을 입력하세요.");
    return;
  }

  try {
    await adminRequest("/users", "POST", { email: newEmail.value.trim(), role: newRole.value });
    notyf.success("사용자를 추가했습니다.");
    newEmail.value = "";
    await fetchUsers();
  } catch (e) {
    notyf.error(e.message);
  }
}

function roleBadgeClass(role) {
  return { student: "badge-success", official: "badge-primary", admin: "badge-danger" }[role] || "badge-primary";
}

async function changeRole(user, newRole) {
  if (newRole === user.role) return;
  if (!confirm(`${user.email}의 역할을 ${newRole}(으)로 변경하시겠습니까?`)) {
    await fetchUsers();
    return;
  }

  try {
    await adminRequest(`/users/${user.id}`, "PATCH", { role: newRole });
    notyf.success("역할을 변경했습니다.");
    await fetchUsers();
  } catch (e) {
    notyf.error(e.message);
    await fetchUsers();
  }
}

async function toggleActive(user) {
  const next = !user.active;
  const action = next ? "활성화" : "비활성화";
  if (!confirm(`${user.email}을(를) ${action}하시겠습니까?`)) return;

  try {
    await adminRequest(`/users/${user.id}`, "PATCH", { active: next });
    notyf.success(`${action}했습니다.`);
    await fetchUsers();
  } catch (e) {
    notyf.error(e.message);
  }
}

async function deleteUser(user) {
  if (!confirm(`${user.email}을(를) 삭제하시겠습니까?`)) return;

  try {
    await adminRequest(`/users/${user.id}`, "DELETE");
    notyf.success("사용자를 삭제했습니다.");
    await fetchUsers();
  } catch (e) {
    notyf.error(e.message);
  }
}

const editing = ref(null);
function inlineInputRef(el) {
  if (el) el.focus();
}

async function saveProfile(user, field, input) {
  editing.value = null;
  const value = field === "phone" ? formatPhone(input) : input;
  if (value === (user[field] || "")) return;
  try {
    await adminRequest(`/users/${user.id}`, "PATCH", { [field]: value });
    const row = users.value.find(row => row.id === user.id);
    if (row) row[field] = value;
  } catch (error) {
    notyf.error(error.message);
  }
}

const adminCount = computed(() => users.value.filter((u) => u.role === "admin").length);

// Filters
const filterRole = ref("all");
const filterActive = ref("all");

const filteredUsers = computed(() => {
  return users.value.filter((u) => {
    if (filterRole.value !== "all" && u.role !== filterRole.value) return false;
    if (filterActive.value === "active" && !u.active) return false;
    if (filterActive.value === "inactive" && u.active) return false;
    return true;
  });
});

const { selectedIds, allSelected, toggleAll, toggleOne, sorted: sortedUsers, handleSort, getSortIcon } =
  useAccountTable(filteredUsers, "role", "desc");

// 서비스 권한은 Official에게만 있으므로 일괄 설정 대상도 Official로 제한한다.
const { catalog, loadCatalog, grantLabels, selectedOfficials, dialog, editAccess, saveAccess, closeAccess } =
  useAccessEditor({ users, selectedIds, reload: fetchUsers, notyf });

// Bulk deactivate
async function bulkDeactivate() {
  const ids = [...selectedIds.value];
  if (ids.length === 0) return;
  if (!confirm(`${ids.length}명의 사용자를 비활성화하시겠습니까?`)) return;

  try {
    const data = await adminRequest("/users/bulk", "PATCH", { ids, active: false });
    notyf.success(`${data.updated}명 비활성화했습니다.`);
    await fetchUsers();
  } catch (e) {
    notyf.error(e.message);
  }
}

// Bulk delete
async function bulkDelete() {
  const ids = [...selectedIds.value];
  if (ids.length === 0) return;
  if (!confirm(`${ids.length}명의 사용자를 삭제하시겠습니까?`)) return;

  try {
    const data = await adminRequest("/users/bulk", "DELETE", { ids });
    notyf.success(`${data.deleted}명 삭제했습니다.`);
    await fetchUsers();
  } catch (e) {
    notyf.error(e.message);
  }
}

function exportCSV() {
  const csv = serializeUsers(users.value);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const date = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `users_${date}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// CSV upload
function uploadCSV() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".csv";
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const users = parseUsers(await file.text());
      const result = await adminRequest("/users/bulk", "POST", { users });
      notyf.success(importSummary(result));
      await fetchUsers();
    } catch (e) {
      notyf.error(e.message);
    }
  };
  input.click();
}

onMounted(() => {
  loadCatalog();
  fetchUsers({ showLoading: true });
});

</script>

<template>
  <div class="manage-container">
    <div class="add-form card">
      <div class="card-header">
        <h3>사용자 추가</h3>
        <div class="header-actions">
          <button type="button" class="btn btn-sm btn-ghost apply-url" title="클릭하여 복사" @click="copyApplyUrl">{{ applyUrl }}</button>
          <router-link to="/applications" class="btn btn-sm btn-primary">계정 신청 관리</router-link>
          <router-link v-if="hasDeviceScopes" to="/devices" class="btn btn-sm btn-primary">태블릿 장비 관리</router-link>
        </div>
      </div>
      <div class="card-body">
        <form @submit.prevent="addUser" class="form-row">
          <input
            v-model="newEmail"
            type="email"
            placeholder="이메일 주소"
            class="form-input"
            required
          />
          <select v-model="newRole" class="form-select">
            <option value="student">Student</option>
            <option value="official">Official</option>
            <option value="admin">Admin</option>
          </select>
          <button type="submit" class="btn btn-primary">추가</button>
        </form>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3>사용자 <span class="count-badge">{{ filteredUsers.length }}</span></h3>
        <div class="header-actions">
          <div class="header-filters">
            <select v-model="filterRole" class="filter-select">
              <option value="all">전체 역할</option>
              <option value="admin">Admin</option>
              <option value="official">Official</option>
              <option value="student">Student</option>
            </select>
            <select v-model="filterActive" class="filter-select">
              <option value="all">전체 상태</option>
              <option value="active">활성</option>
              <option value="inactive">비활성</option>
            </select>
          </div>
          <div class="header-btns">
            <button
              v-if="selectedIds.size > 0"
              class="btn btn-sm btn-primary"
              :disabled="!catalog || selectedOfficials.length === 0"
              :title="selectedOfficials.length === 0 ? '선택한 계정 중 Official이 없습니다' : ''"
              @click="editAccess()"
            >
              선택 권한 설정 ({{ selectedOfficials.length }})
            </button>
            <button v-if="selectedIds.size > 0" class="btn btn-sm btn-ghost" @click="bulkDeactivate">선택 비활성화 ({{ selectedIds.size }})</button>
            <button v-if="selectedIds.size > 0" class="btn btn-sm btn-danger" @click="bulkDelete">선택 삭제 ({{ selectedIds.size }})</button>
            <button class="btn btn-sm btn-ghost" @click="exportCSV">CSV 다운로드</button>
            <button class="btn btn-sm btn-ghost" @click="uploadCSV">CSV 업로드</button>
          </div>
        </div>
      </div>

      <div class="card-body table-body">
        <div v-if="loading" class="loading">
          <div class="loading-spinner"></div>
        </div>

        <div v-else class="table-container">
          <table class="data-table users-table">
            <thead>
              <tr>
                <th class="col-check"><input type="checkbox" :checked="allSelected" @change="toggleAll" /></th>
                <th class="col-account sortable" @click="handleSort('email')">계정 <span class="sort-icon">{{ getSortIcon('email') }}</span></th>
                <th class="col-role sortable" @click="handleSort('role')">역할 <span class="sort-icon">{{ getSortIcon('role') }}</span></th>
                <th class="col-access">권한</th>
                <th class="col-realname sortable" @click="handleSort('realname')">실명 <span class="sort-icon">{{ getSortIcon('realname') }}</span></th>
                <th class="col-phone">전화번호</th>
                <th class="col-affiliation">학교/팀</th>
                <th class="col-date sortable" @click="handleSort('created_at')">등록일 <span class="sort-icon">{{ getSortIcon('created_at') }}</span></th>
                <th class="col-action">액션</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="user in sortedUsers" :key="user.id" :class="{ 'row-inactive': !user.active }">
                <td class="col-check"><input type="checkbox" :checked="selectedIds.has(user.id)" @change="toggleOne(user.id)" /></td>
                <td class="col-account">{{ formatAccountIdentity(user) }}</td>
                <td class="col-role">
                  <span class="badge" :class="roleBadgeClass(user.role)">{{ user.role }}</span>
                </td>
                <td class="col-access">
                  <span v-if="user.role === 'admin'" class="badge badge-danger access-badge">전체</span>
                  <div v-else-if="user.role === 'official'" class="access-badges">
                    <span v-for="label in grantLabels(user)" :key="label" class="badge badge-primary access-badge">{{ label }}</span>
                    <span v-if="!user.grants?.length" class="access-empty">없음</span>
                  </div>
                  <span v-else class="access-empty">-</span>
                </td>
                <td class="col-realname inline-edit-cell" @click="editing = { id: user.id, field: 'realname' }">
                  <input
                    v-if="editing?.id === user.id && editing.field === 'realname'"
                    :ref="inlineInputRef"
                    class="inline-edit-input"
                    type="text"
                    :value="user.realname || ''"
                    @blur="saveProfile(user, 'realname', $event.target.value)"
                    @keyup.enter="$event.target.blur()"
                  />
                  <span v-else class="inline-edit-text">{{ user.realname || '' }}</span>
                </td>
                <td class="col-phone inline-edit-cell" @click="editing = { id: user.id, field: 'phone' }">
                  <input
                    v-if="editing?.id === user.id && editing.field === 'phone'"
                    :ref="inlineInputRef"
                    class="inline-edit-input"
                    type="tel"
                    :value="user.phone || ''"
                    maxlength="13"
                    @blur="saveProfile(user, 'phone', $event.target.value)"
                    @keyup.enter="$event.target.blur()"
                  />
                  <span v-else class="inline-edit-text">{{ user.phone || '' }}</span>
                </td>
                <td class="col-affiliation inline-edit-cell" @click="editing = { id: user.id, field: 'affiliation' }">
                  <input
                    v-if="editing?.id === user.id && editing.field === 'affiliation'"
                    :ref="inlineInputRef"
                    class="inline-edit-input"
                    type="text"
                    :value="user.affiliation || ''"
                    @blur="saveProfile(user, 'affiliation', $event.target.value)"
                    @keyup.enter="$event.target.blur()"
                  />
                  <span v-else class="inline-edit-text">{{ user.affiliation || '' }}</span>
                </td>
                <td class="col-date">{{ formatTimestamp(user.created_at) }}</td>
                <td class="col-action">
                  <div class="action-btns">
                    <select
                      class="role-select"
                      :value="user.role"
                      @change="changeRole(user, $event.target.value)"
                      :disabled="user.protected || (user.role === 'admin' && adminCount <= 1)"
                      :title="user.protected ? '기본 관리자의 역할은 변경할 수 없습니다' : user.role === 'admin' && adminCount <= 1 ? '마지막 관리자는 강등할 수 없습니다' : ''"
                    >
                      <option value="student">Student</option>
                      <option value="official">Official</option>
                      <option value="admin">Admin</option>
                    </select>
                    <button v-if="user.role === 'official'" class="btn btn-sm btn-primary" :disabled="!catalog" @click="editAccess(user)">권한 편집</button>
                    <button
                      class="btn btn-sm"
                      :class="user.active ? 'btn-ghost' : 'btn-primary'"
                      @click="toggleActive(user)"
                      :disabled="user.protected"
                      :title="user.protected ? '기본 관리자는 비활성화할 수 없습니다' : ''"
                    >
                      {{ user.active ? "비활성화" : "활성화" }}
                    </button>
                    <button
                      class="btn btn-sm btn-danger"
                      @click="deleteUser(user)"
                      :disabled="user.protected || (user.role === 'admin' && adminCount <= 1)"
                      :title="user.protected ? '기본 관리자는 삭제할 수 없습니다' : user.role === 'admin' && adminCount <= 1 ? '마지막 관리자는 삭제할 수 없습니다' : ''"
                    >
                      삭제
                    </button>
                  </div>
                </td>
              </tr>
              <tr v-if="users.length === 0">
                <td colspan="10" class="empty-state">사용자가 없습니다.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="card ops-card" @click="closeOpsDropdown">
      <div class="card-header">
        <h3>운영 오피셜 연락처</h3>
        <span class="ops-desc">Official과 Admin의 사이드바에 표시</span>
      </div>
      <div class="ops-body">
        <div class="ops-select">
          <div class="select-display" @click.stop="openOpsDropdown($event)">
            <span class="select-placeholder">사용자 추가...</span>
          </div>
          <div v-if="opsDropdownOpen" class="select-dropdown" :style="opsDropdownStyle" @click.stop>
            <input
              class="select-search"
              type="text"
              v-model="opsDropdownSearch"
              placeholder="검색..."
              autofocus
            />
            <div class="select-options">
              <div
                v-for="u in opsFilteredUsers"
                :key="u.id"
                class="select-option"
                @mousedown.prevent="setDisplayed(u, true)"
              >
                <span class="option-name">{{ u.realname ? (u.phone ? `${u.realname} (${u.phone})` : u.realname) : u.name || u.email }}</span>
                <span class="option-email">{{ u.email }}</span>
              </div>
              <div v-if="opsFilteredUsers.length === 0" class="select-empty">결과 없음</div>
            </div>
          </div>
        </div>
      </div>
      <div class="table-body">
        <div class="table-container">
          <table class="data-table ops-table">
            <thead>
              <tr>
                <th class="col-order">순서</th>
                <th class="col-email">이메일</th>
                <th class="col-name">이름</th>
                <th class="col-role">역할</th>
                <th class="col-realname">실명</th>
                <th class="col-phone">전화번호</th>
                <th class="col-description">설명</th>
                <th class="col-action">액션</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="u in opsDisplayUsers"
                :key="u.id"
                class="ops-contact-row"
                :class="{ 'ops-contact-row-dragging': opsDragUserId === u.id }"
                :data-ops-contact-id="u.id"
              >
                <td class="col-order">
                  <button
                    type="button"
                    class="ops-drag-handle"
                    :class="{ 'ops-drag-handle-active': opsDragUserId === u.id }"
                    :disabled="opsOrderSaving"
                    :aria-label="`${u.realname || u.name || u.email} 드래그하여 순서 변경`"
                    :aria-pressed="opsDragUserId === u.id"
                    title="드래그하여 순서 변경"
                    @pointerdown="startOpsDrag($event, u.id)"
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <circle cx="5" cy="3" r="1.25" />
                      <circle cx="11" cy="3" r="1.25" />
                      <circle cx="5" cy="8" r="1.25" />
                      <circle cx="11" cy="8" r="1.25" />
                      <circle cx="5" cy="13" r="1.25" />
                      <circle cx="11" cy="13" r="1.25" />
                    </svg>
                  </button>
                </td>
                <td class="col-email">{{ u.email }}</td>
                <td class="col-name">{{ u.name || '-' }}</td>
                <td class="col-role"><span class="badge" :class="roleBadgeClass(u.role)">{{ u.role }}</span></td>
                <td class="col-realname">{{ u.realname || '-' }}</td>
                <td class="col-phone">{{ u.phone || '-' }}</td>
                <td class="col-description inline-edit-cell" @click="editingOpsDescriptionId = u.id">
                  <input
                    v-if="editingOpsDescriptionId === u.id"
                    :ref="inlineInputRef"
                    class="inline-edit-input"
                    type="text"
                    :value="u.opsDescription"
                    maxlength="30"
                    aria-label="운영 연락처 설명"
                    @blur="handleOpsDescriptionChange(u, $event.target.value)"
                    @keyup.enter="$event.target.blur()"
                  />
                  <span v-else class="inline-edit-text ops-description-text">{{ u.opsDescription || '설명 입력' }}</span>
                </td>
                <td class="col-action"><div class="action-btns"><button class="btn btn-sm btn-danger" @click="setDisplayed(u, false)">제거</button></div></td>
              </tr>
              <tr v-if="opsDisplayUsers.length === 0">
                <td colspan="8" class="empty-state">표시할 사용자가 없습니다.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <AccessDialog
      v-if="dialog"
      :dialog="dialog"
      :controls="catalog.accessControls"
      @close="closeAccess"
      @save="saveAccess"
    />
  </div>
</template>

<style>
@import "@shared/browser/styles/base.css";
</style>

<style scoped>
.manage-container {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
}

.form-row {
  display: flex;
  gap: 0.75rem;
  align-items: center;
}

.form-row .form-input {
  flex: 1;
}

.card-header {
  display: flex;
  align-items: center;
}

.header-actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  margin-left: auto;
}

.apply-url {
  font-family: "JetBrains Mono", monospace;
  max-width: min(22rem, 100%);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.header-filters,
.header-btns {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.filter-select {
  padding: 0.3rem 0.5rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  font-size: 0.75rem;
  background: var(--bg-input);
  color: var(--text-primary);
  cursor: pointer;
}

.col-check {
  width: 1%;
  white-space: nowrap;
  text-align: center !important;
}

.col-check input[type="checkbox"] {
  cursor: pointer;
  width: 1rem;
  height: 1rem;
}

.count-badge {
  background: var(--accent-primary);
  color: white;
  font-size: 0.75rem;
  font-weight: 600;
  padding: 0.125rem 0.5rem;
  border-radius: 12px;
  margin-left: 0.25rem;
}

.table-body {
  padding: 0 !important;
  overflow: auto;
}

.users-table {
  width: 100%;
}

.col-email,
.col-name,
.col-account,
.col-role,
.col-realname,
.col-phone,
.col-affiliation,
.col-date,
.col-action {
  width: 1%;
  white-space: nowrap;
}

.col-realname,
.col-phone,
.col-affiliation {
  font-size: 0.8125rem;
}

.col-email,
.col-account {
  font-size: 0.8125rem;
}

.col-name {
  font-size: 0.8125rem;
}

.col-role {
  text-align: center !important;
}

/* The only column allowed to wrap; it absorbs the width the 1% columns give up. */
.col-access {
  min-width: 14rem;
}

.access-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

.access-badge {
  padding: 0.125rem 0.4rem;
  font-size: 0.6875rem;
  white-space: nowrap;
}

.access-empty {
  font-size: 0.8125rem;
  color: var(--text-tertiary);
}

/* Sortable headers */
.sortable {
  cursor: pointer;
  user-select: none;
  transition: background-color 0.15s ease;
}

.sortable:hover {
  background: var(--bg-hover);
}

.sort-icon {
  display: inline-block;
  width: 1em;
  text-align: center;
  opacity: 0.5;
  font-size: 0.75rem;
}

.col-date {
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

/* Inline click-to-edit (realname, phone) */
.inline-edit-cell {
  cursor: text;
  min-width: 5rem;
  font-size: 0.8125rem;
}

.inline-edit-text {
  display: inline-block;
  min-width: 2em;
  min-height: 1.25em;
}

.inline-edit-input {
  width: 100%;
  padding: 0.25rem 0.5rem;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 0.8125rem;
  transition: all 0.2s ease;
}

.inline-edit-input:hover {
  border-color: var(--border-color);
}

.inline-edit-input:focus {
  outline: none;
  background: var(--bg-input);
  border-color: var(--border-focus);
  box-shadow: 0 0 0 3px rgba(94, 106, 210, 0.15);
}

.col-phone {
  white-space: nowrap;
}

/* Action buttons */
.role-select {
  padding: 0.25rem 0.375rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  font-size: 0.75rem;
  background: var(--bg-input);
  color: var(--text-primary);
  cursor: pointer;
}

.action-btns {
  display: flex;
  gap: 0.5rem;
}

.row-inactive {
  opacity: 0.45;
}

/* 운영 오피셜 연락처 */
.ops-desc {
  font-size: 0.75rem;
  color: var(--text-secondary);
  margin-left: 0.5rem;
}

.ops-body {
  padding: 1rem 1.25rem;
}

.ops-select {
  position: relative;
  margin-bottom: 0.75rem;
}

.ops-select .select-display {
  display: flex;
  align-items: center;
  padding: 0.25rem 0.5rem;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  cursor: pointer;
  font-size: 0.75rem;
  min-height: 1.75rem;
  background: var(--bg-input);
  transition: border-color 0.15s ease;
}

.ops-select .select-display:hover { border-color: var(--accent-primary); }
.ops-select .select-placeholder { color: var(--text-tertiary); flex: 1; }

.ops-select .select-dropdown {
  position: fixed;
  z-index: 100;
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
}

.ops-select .select-search {
  width: 100%;
  padding: 0.5rem;
  border: none;
  border-bottom: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-primary);
  font-size: 0.75rem;
  outline: none;
}

.ops-select .select-options { max-height: 160px; overflow-y: auto; }

.ops-select .select-option {
  padding: 0.375rem 0.5rem;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 0.0625rem;
  transition: background 0.1s ease;
}

.ops-select .select-option:hover { background: var(--bg-hover); }
.ops-select .option-name { font-size: 0.75rem; color: var(--text-primary); }
.ops-select .option-email { font-size: 0.6875rem; color: var(--text-tertiary); }
.ops-select .select-empty { padding: 0.5rem; text-align: center; font-size: 0.75rem; color: var(--text-tertiary); }

.ops-table {
  width: 100%;
}

.ops-table .col-description {
  min-width: 8rem;
}

.ops-table .col-order {
  width: 3.5rem;
}

.ops-drag-handle {
  display: inline-grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-tertiary);
  cursor: grab;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  transition: color 0.15s ease, background 0.15s ease;
}

.ops-drag-handle:hover,
.ops-drag-handle:focus-visible {
  color: var(--accent-primary);
  background: var(--bg-hover);
  outline: none;
}

.ops-drag-handle:focus-visible {
  box-shadow: 0 0 0 2px var(--border-focus);
}

.ops-drag-handle:disabled {
  cursor: wait;
  opacity: 0.45;
}

.ops-drag-handle-active {
  cursor: grabbing;
  color: var(--accent-primary);
  background: var(--bg-hover);
}

.ops-drag-handle svg {
  width: 1rem;
  height: 1rem;
  fill: currentColor;
}

.ops-contact-row-dragging {
  background: var(--bg-hover);
  box-shadow: inset 3px 0 var(--accent-primary);
  opacity: 0.75;
}

.ops-description-text {
  color: var(--text-secondary);
}

@media (max-width: 768px) {
  .form-row {
    flex-direction: column;
  }

  .form-row .form-input,
  .form-select {
    width: 100%;
  }

  .card-header {
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .header-actions {
    flex-direction: column;
    width: 100%;
  }

  .header-filters,
  .header-btns {
    width: 100%;
  }

  .header-filters {
    flex: 1;
  }

  .header-filters .filter-select {
    flex: 1;
  }

  .ops-desc {
    margin-left: 0;
  }
}
</style>
