import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

const SUMMARY_COLLAPSE_MS = 220;
const SCROLL_TARGET_GAP = 8;
const SCROLL_POSITION_EPSILON = 1;
const NAVIGATION_SETTLE_FRAMES = 6;

export function useSheetNavigation(activeTab) {
  const outlineOpen = ref(false);
  const failedOpen = ref(false);
  const missingOpen = ref(false);
  const memoOpen = ref(false);
  const currentViewportItemId = ref(null);
  const navigationStatusItemId = ref(null);
  const highlightedStatusItemId = computed(() => navigationStatusItemId.value || currentViewportItemId.value);

  let disposed = false;
  let generation = 0;
  let scrollTimer;
  let collapseTimer;
  let restoreFrame = null;
  let currentItemFrame = null;
  let navigationSettleFrame = null;

  function cancelNavigation() {
    generation++;
    clearTimeout(collapseTimer);
    if (restoreFrame !== null) window.cancelAnimationFrame(restoreFrame);
    if (navigationSettleFrame !== null) window.cancelAnimationFrame(navigationSettleFrame);
    restoreFrame = navigationSettleFrame = null;
    navigationStatusItemId.value = null;
  }

  function interruptNavigation() {
    if (navigationStatusItemId.value === null && restoreFrame === null) return;
    cancelNavigation();
    scheduleCurrentViewportItemUpdate();
  }

  // Some browsers never move the viewport for a clamped or interrupted scroll.
  // Release the highlight after a bounded number of stationary frames in either case.
  function watchScrollEnd(startY) {
    let lastY = startY;
    let moved = false;
    let still = 0;
    function check() {
      const nextY = window.scrollY;
      if (Math.abs(nextY - lastY) > 0.5) {
        lastY = nextY;
        moved = true;
        still = 0;
      } else if (++still >= (moved ? NAVIGATION_SETTLE_FRAMES : 30)) {
        navigationSettleFrame = null;
        if (moved) currentViewportItemId.value = navigationStatusItemId.value;
        else scheduleCurrentViewportItemUpdate();
        navigationStatusItemId.value = null;
        return;
      }
      navigationSettleFrame = window.requestAnimationFrame(check);
    }
    navigationSettleFrame = window.requestAnimationFrame(check);
  }

  function scrollBelowProgress(element) {
    const progressHeight = document.querySelector(".inspection-progress")?.getBoundingClientRect().height || 0;
    const elementTop = window.scrollY + element.getBoundingClientRect().top;
    const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const targetTop = Math.min(maxScrollY, Math.max(0, elementTop - progressHeight - SCROLL_TARGET_GAP));
    const willScroll = Math.abs(window.scrollY - targetTop) > 1;
    window.scrollTo({
      top: targetTop,
      behavior: "smooth",
    });
    return willScroll;
  }

  function collapse() {
    outlineOpen.value = failedOpen.value = missingOpen.value = memoOpen.value = false;
  }

  async function scrollToItem(itemId, waitForMemo = false) {
    cancelNavigation();
    const current = generation;
    navigationStatusItemId.value = String(itemId);
    collapse();
    await nextTick();
    if (disposed || current !== generation) return;
    function move() {
      const el = document.getElementById(`item-${itemId}`);
      if (!el) return interruptNavigation();
      const startY = window.scrollY;
      if (scrollBelowProgress(el)) watchScrollEnd(startY);
      else {
        currentViewportItemId.value = navigationStatusItemId.value;
        navigationStatusItemId.value = null;
      }
    }
    if (waitForMemo) collapseTimer = setTimeout(move, SUMMARY_COLLAPSE_MS);
    else move();
  }

  async function scrollToHeading(id) {
    cancelNavigation();
    const current = generation;
    outlineOpen.value = false;
    await nextTick();
    if (disposed || current !== generation) return;
    const el = document.getElementById(id);
    if (el) scrollBelowProgress(el);
  }

  function scrollToTop() {
    cancelNavigation();
    outlineOpen.value = false;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function restoreScroll(savedY) {
    if (disposed) return;
    cancelNavigation();
    restoreFrame = window.requestAnimationFrame(() => {
      restoreFrame = null;
      window.scrollTo(0, savedY);
      scheduleCurrentViewportItemUpdate();
    });
  }

  function updateCurrentViewportItem() {
    currentItemFrame = null;
    if (navigationStatusItemId.value !== null) return;
    const rows = document.querySelectorAll(".item-row[data-item-id]");
    const progressBottom = document.querySelector(".inspection-progress")?.getBoundingClientRect().bottom || 0;
    const threshold = progressBottom + SCROLL_TARGET_GAP + SCROLL_POSITION_EPSILON;

    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (rows[middle].getBoundingClientRect().bottom <= threshold) low = middle + 1;
      else high = middle;
    }

    const row = rows[low];
    const rect = row?.getBoundingClientRect();
    currentViewportItemId.value = rect && rect.top < window.innerHeight
      ? row.dataset.itemId
      : null;
  }

  function scheduleCurrentViewportItemUpdate() {
    if (!disposed && currentItemFrame === null) {
      currentItemFrame = window.requestAnimationFrame(updateCurrentViewportItem);
    }
  }

  function onScroll() {
    if (navigationStatusItemId.value === null) {
      scheduleCurrentViewportItemUpdate();
    }
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      sessionStorage.setItem("inspectionScrollY", window.scrollY);
    }, 200);
  }

  watch(activeTab, () => {
    cancelNavigation();
    collapse();
    currentViewportItemId.value = null;
    clearTimeout(scrollTimer);
    sessionStorage.setItem("inspectionScrollY", 0);
    window.scrollTo(0, 0);
    nextTick(scheduleCurrentViewportItemUpdate);
  });

  onMounted(() => {
    window.addEventListener("scroll", onScroll);
    window.addEventListener("resize", scheduleCurrentViewportItemUpdate);
    window.addEventListener("pointerdown", interruptNavigation, { passive: true });
    window.addEventListener("wheel", interruptNavigation, { passive: true });
    scheduleCurrentViewportItemUpdate();
  });

  onBeforeUnmount(() => {
    disposed = true;
    cancelNavigation();
    clearTimeout(scrollTimer);
    if (currentItemFrame !== null) window.cancelAnimationFrame(currentItemFrame);
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", scheduleCurrentViewportItemUpdate);
    window.removeEventListener("pointerdown", interruptNavigation);
    window.removeEventListener("wheel", interruptNavigation);
  });

  return {
    outlineOpen, failedOpen, missingOpen, memoOpen, currentViewportItemId, highlightedStatusItemId,
    restoreScroll, scrollToItem, scrollToTop,
    scrollToMemoItem: item => scrollToItem(item.id, memoOpen.value),
    scrollToSub: id => scrollToHeading(`sub-${id}`),
    scrollToGroup: id => scrollToHeading(`group-${id}`),
  };
}
