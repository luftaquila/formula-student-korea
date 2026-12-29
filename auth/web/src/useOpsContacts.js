import { computed, onScopeDispose, ref } from "vue";
import { createLatestRequest } from "../../../shared/browser/latest-request.js";
import { adminRequest } from "./admin-api.js";
import { useContactDrag } from "./useContactDrag.js";

export function useOpsContacts({ users, notyf, request = adminRequest }) {
  const descriptions = ref(new Map());
  const order = ref([]);
  const opsOrderSaving = ref(false);
  const editingOpsDescriptionId = ref(null);
  const opsDropdownOpen = ref(false);
  const opsDropdownSearch = ref("");
  const opsDropdownStyle = ref({});
  const reads = createLatestRequest();
  let disposed = false;
  onScopeDispose(() => { disposed = true; reads.invalidate(); });

  async function fetchOpsDisplay() {
    const current = reads.begin();
    try {
      const data = await request("/ops-contacts");
      if (!current()) return;
      cancel();
      descriptions.value = new Map(data.map(row => [row.id, row.description || ""]));
      order.value = data.map(row => row.id);
    } catch (error) {
      if (current()) notyf.error(error.message);
    }
  }

  const opsFilteredUsers = computed(() => {
    const q = opsDropdownSearch.value.toLowerCase();
    return users.value.filter(user => user.active && ["official", "admin"].includes(user.role)
      && !descriptions.value.has(user.id)
      && [user.email, user.name, user.realname].some(value => (value || "").toLowerCase().includes(q)));
  });
  const byId = computed(() => new Map(users.value.map(user => [user.id, user])));
  const opsDisplayUsers = computed(() => order.value.filter(id => byId.value.has(id))
    .map(id => ({ ...byId.value.get(id), opsDescription: descriptions.value.get(id) || "" })));

  const { opsDragUserId, startOpsDrag, cancel } = useContactDrag({
    order, saving: opsOrderSaving, persist: persistOrder,
    onStart() { closeOpsDropdown(); reads.invalidate(); },
  });

  async function persistOrder(previous) {
    opsOrderSaving.value = true;
    const next = [...order.value];
    try {
      await request("/ops-contacts/reorder", "POST", { user_ids: next });
      if (!disposed) {
        reads.invalidate();
        order.value = next;
      }
    } catch (error) {
      if (disposed) return;
      order.value = previous;
      notyf.error(error.message);
      await fetchOpsDisplay();
    } finally {
      opsOrderSaving.value = false;
    }
  }

  async function handleOpsDescriptionChange(user, value) {
    editingOpsDescriptionId.value = null;
    const description = value.trim();
    if (description === user.opsDescription) return;
    try {
      const data = await request(`/ops-contacts/${user.id}`, "PATCH", { description });
      if (!disposed && descriptions.value.has(user.id)) descriptions.value.set(user.id, data.description);
    } catch (error) {
      if (!disposed) notyf.error(error.message);
    }
  }

  function openOpsDropdown(event) {
    if (opsOrderSaving.value || opsDragUserId.value) return;
    opsDropdownOpen.value = true;
    opsDropdownSearch.value = "";
    const rect = event.currentTarget.getBoundingClientRect();
    const style = { left: `${rect.left}px`, width: `${rect.width}px` };
    if (window.innerHeight - rect.bottom < 220) style.bottom = `${window.innerHeight - rect.top + 4}px`;
    else style.top = `${rect.bottom + 4}px`;
    opsDropdownStyle.value = style;
  }

  function closeOpsDropdown() {
    opsDropdownOpen.value = false;
  }

  async function setDisplayed(user, visible) {
    if (opsOrderSaving.value || opsDragUserId.value) return;
    closeOpsDropdown();
    opsOrderSaving.value = true;
    try {
      if (visible) await request("/ops-contacts", "POST", { user_id: user.id });
      else await request(`/ops-contacts/${user.id}`, "DELETE");
      if (!disposed) await fetchOpsDisplay();
    } catch (error) {
      if (!disposed) notyf.error(error.message);
    } finally {
      opsOrderSaving.value = false;
    }
  }

  return {
    opsOrderSaving, opsDragUserId, startOpsDrag, opsFilteredUsers, opsDisplayUsers,
    editingOpsDescriptionId, handleOpsDescriptionChange, fetchOpsDisplay, setDisplayed,
    opsDropdownOpen, opsDropdownSearch, opsDropdownStyle, openOpsDropdown, closeOpsDropdown,
  };
}
