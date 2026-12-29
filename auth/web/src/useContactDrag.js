import { onScopeDispose, ref } from "vue";

export function useContactDrag({ order, saving, persist, onStart }) {
  const opsDragUserId = ref(null);
  let pointer = null;
  let frame = null;

  function reorder() {
    const row = document.elementFromPoint(pointer.x, pointer.y)?.closest("tr[data-ops-contact-id]");
    if (!row) return;
    const from = order.value.indexOf(opsDragUserId.value);
    const to = order.value.indexOf(Number(row.dataset.opsContactId));
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = order.value.splice(from, 1);
    order.value.splice(to, 0, moved);
  }

  function scroll() {
    frame = null;
    if (!pointer) return;
    const edge = Math.min(80, window.innerHeight * 0.15);
    const distance = pointer.y < edge ? pointer.y - edge : Math.max(0, pointer.y - window.innerHeight + edge);
    if (!distance || !edge) return;
    window.scrollBy(0, Math.sign(distance) * Math.ceil(Math.abs(distance) / edge * 14));
    reorder();
    frame = requestAnimationFrame(scroll);
  }

  function move(event) {
    if (event.pointerId !== pointer?.id) return;
    event.preventDefault();
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    reorder();
    if (frame === null) frame = requestAnimationFrame(scroll);
  }

  function release() {
    const { handle, id } = pointer;
    pointer = null;
    opsDragUserId.value = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("blur", cancel);
    handle.removeEventListener("lostpointercapture", cancel);
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
  }

  function cancel(event) {
    if (!pointer || (event?.pointerId != null && event.pointerId !== pointer.id)) return;
    order.value = pointer.original;
    release();
  }

  function finish(event) {
    if (event.pointerId !== pointer?.id) return;
    const { original } = pointer;
    release();
    if (original.some((id, index) => id !== order.value[index])) return persist(original);
  }

  function startOpsDrag(event, userId) {
    if (saving.value || pointer || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    const handle = event.currentTarget;
    try { handle.setPointerCapture(event.pointerId); }
    catch { return; } // The pointer might have already been released.
    onStart();
    opsDragUserId.value = userId;
    pointer = { id: event.pointerId, handle, x: event.clientX, y: event.clientY, original: [...order.value] };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    handle.addEventListener("lostpointercapture", cancel);
  }

  onScopeDispose(cancel);
  return { opsDragUserId, startOpsDrag, cancel };
}
