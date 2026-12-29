import { computed, onScopeDispose, ref } from "vue";
import { adminRequest } from "./admin-api.js";

export function useAccessEditor({ users, selectedIds, reload, notyf, request = adminRequest }) {
  const catalog = ref(null);
  const dialog = ref(null);
  const labels = computed(() => new Map(catalog.value?.permissions.map(p => [p.key, p.label])));
  const grantLabels = user => (user.grants || []).map(key => labels.value.get(key) || key);
  const selectedOfficials = computed(() =>
    users.value.filter(user => selectedIds.value.has(user.id) && user.role === "official"));
  let disposed = false;
  onScopeDispose(() => { disposed = true; });

  async function loadCatalog() {
    try {
      const data = await request("/access/catalog");
      if (!Array.isArray(data?.permissions) || !Array.isArray(data?.accessControls)) {
        throw new Error("서비스 권한 목록을 읽을 수 없습니다.");
      }
      if (!disposed) catalog.value = data;
    } catch (error) {
      if (!disposed) notyf.error(error.message);
    }
  }

  function editAccess(single = null) {
    if (!catalog.value || dialog.value) return;
    const targets = single ? [single] : selectedOfficials.value;
    if (!targets.length) return;
    // The server retains grants that are currently outside the site's catalog.
    const sets = targets.map(user => new Set(user.grants.filter(key => labels.value.has(key))));
    const common = [...sets[0]].filter(key => sets.every(set => set.has(key)));
    dialog.value = {
      single, targets, common, saving: false,
      skipped: single ? 0 : selectedIds.value.size - targets.length,
      differ: sets.some(set => set.size !== common.length),
      revisions: targets.map(user => ({ id: user.id, expectedRevision: user.accessRevision })),
    };
  }

  function closeAccess() {
    if (!dialog.value?.saving) dialog.value = null;
  }

  function applyConflict(single, data) {
    if (data?.code !== "ACCESS_STALE_WRITE") return;
    const stale = single ? [{ id: single.id, current: data.current }] : data.stale;
    for (const { id, current } of stale || []) {
      const user = users.value.find(row => row.id === id);
      if (user && current?.accessRevision >= user.accessRevision) {
        user.grants = current.grants;
        user.permissions = current.permissions;
        user.accessRevision = current.accessRevision;
      }
    }
  }

  async function saveAccess(grants) {
    const state = dialog.value;
    if (!state || state.saving) return;
    const { single, revisions } = state;
    state.saving = true;
    try {
      if (single) {
        await request(`/users/${single.id}/access`, "PUT", { expectedRevision: revisions[0].expectedRevision, grants });
      } else {
        await request("/users/bulk/access", "PUT", { users: revisions, grants });
      }
      if (disposed) return;
      dialog.value = null;
      notyf.success(single ? "서비스 권한을 변경했습니다." : `${revisions.length}명의 서비스 권한을 변경했습니다.`);
    } catch (error) {
      if (disposed) return;
      notyf.error(error.message);
      if (error.status !== 409 && error.status !== 404) return;
      applyConflict(single, error.data);
      dialog.value = null;
      await reload({ keepSelection: true });
      return;
    } finally {
      state.saving = false;
    }
    await reload();
  }

  return { catalog, loadCatalog, grantLabels, selectedOfficials, dialog, editAccess, saveAccess, closeAccess };
}
