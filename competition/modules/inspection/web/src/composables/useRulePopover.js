import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { sanitizeRuleContentHtml } from "../utils/rule-text.js";

export function useRulePopover(activeTab, fetchSheetRuleContent) {
  let disposed = false;
  const rulePopoverStates = ref({});
  const RULE_POPOVER_GAP = 8;
  const openRulePopoverItemId = ref(null);
  let rulePopoverTrigger = null;
  let rulePopoverViewportWidth = null;
  let rulePopoverOpenedAtScrollY = 0;
  let rulePopoverHasScrolled = false;

  function rulePopoverId(itemId) {
    return `rule-popover-${itemId}`;
  }

  function rulePopoverState(itemId) {
    return rulePopoverStates.value[itemId] || { loading: false, error: "", rules: [] };
  }

  function closeRulePopover({ restoreFocus = false } = {}) {
    const trigger = rulePopoverTrigger;
    openRulePopoverItemId.value = null;
    rulePopoverTrigger = null;
    rulePopoverViewportWidth = null;
    rulePopoverHasScrolled = false;
    if (restoreFocus) trigger?.focus();
  }

  function onRulePopoverDocumentClick(event) {
    if (openRulePopoverItemId.value === null) return;
    const popover = document.getElementById(rulePopoverId(openRulePopoverItemId.value));
    if (popover?.contains(event.target) || rulePopoverTrigger?.contains(event.target)) return;
    closeRulePopover();
  }

  function onRulePopoverKeydown(event) {
    if (event.key === "Escape" && openRulePopoverItemId.value !== null) {
      event.preventDefault();
      closeRulePopover({ restoreFocus: true });
    }
  }

  function positionOpenRulePopover() {
    if (openRulePopoverItemId.value === null || !rulePopoverTrigger?.isConnected) return;
    const viewportWidth = document.documentElement.clientWidth;
    if (viewportWidth === rulePopoverViewportWidth) return;
    positionRulePopover(openRulePopoverItemId.value, rulePopoverTrigger);
  }

  async function loadRulePopover(item) {
    const current = rulePopoverState(item.id);
    if (current.loading || current.rules.length) return;
    rulePopoverStates.value = {
      ...rulePopoverStates.value,
      [item.id]: { loading: true, error: "", rules: [] },
    };
    try {
      const payload = await fetchSheetRuleContent(item.id);
      if (disposed) return;
      if (!Array.isArray(payload?.rules)) {
        throw new Error("규정 원문 응답이 올바르지 않습니다.");
      }
      const rules = payload.rules.map((rule) => {
        const contentHtml = sanitizeRuleContentHtml(rule.content_html);
        if (!contentHtml) throw new Error("규정 원문에서 연결된 조항을 찾을 수 없습니다.");
        return { ...rule, contentHtml, referenceIndex: rule.reference_index };
      });
      rulePopoverStates.value = {
        ...rulePopoverStates.value,
        [item.id]: { loading: false, error: "", rules },
      };
    } catch (cause) {
      if (disposed) return;
      rulePopoverStates.value = {
        ...rulePopoverStates.value,
        [item.id]: {
          loading: false,
          error: cause?.message || "규정 원문을 불러올 수 없습니다.",
          rules: [],
        },
      };
    }
  }

  function positionRulePopover(itemId, trigger) {
    const popover = document.getElementById(rulePopoverId(itemId));
    if (!popover || openRulePopoverItemId.value !== String(itemId)) return;
    const triggerRect = trigger.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const edge = 12;
    const gap = RULE_POPOVER_GAP;
    const progressRect = document.querySelector(".inspection-progress")?.getBoundingClientRect();
    const protectedTop = progressRect && progressRect.bottom > edge && progressRect.top < viewportHeight
      ? Math.min(viewportHeight - edge, progressRect.bottom + gap)
      : edge;
    const desiredHeight = Math.min(480, popover.scrollHeight + 2);
    const belowTop = Math.max(protectedTop, triggerRect.bottom + gap);
    const belowSpace = Math.max(0, viewportHeight - edge - belowTop);
    const aboveBottom = Math.max(protectedTop, triggerRect.top - gap);
    const aboveSpace = Math.max(0, aboveBottom - protectedTop);
    const placeBelow = desiredHeight <= belowSpace
      || (desiredHeight > aboveSpace && belowSpace >= aboveSpace);
    const availableHeight = placeBelow ? belowSpace : aboveSpace;
    popover.style.maxHeight = `${Math.min(480, availableHeight)}px`;
    const popoverRect = popover.getBoundingClientRect();
    const left = Math.min(
      Math.max(edge, triggerRect.right - popoverRect.width),
      viewportWidth - popoverRect.width - edge,
    );
    const top = placeBelow
      ? belowTop
      : Math.max(protectedTop, aboveBottom - popoverRect.height);
    popover.style.left = `${left + window.scrollX}px`;
    popover.style.top = `${top + window.scrollY}px`;
    rulePopoverViewportWidth = viewportWidth;
  }

  async function onRulePopoverClick(item, event) {
    const trigger = event.currentTarget;
    const itemId = String(item.id);
    if (openRulePopoverItemId.value === itemId) {
      closeRulePopover();
      return;
    }
    openRulePopoverItemId.value = itemId;
    rulePopoverTrigger = trigger;
    rulePopoverOpenedAtScrollY = window.scrollY;
    rulePopoverHasScrolled = false;
    await nextTick();
    if (disposed || rulePopoverTrigger !== trigger) return;
    positionRulePopover(item.id, trigger);
    await loadRulePopover(item);
    await nextTick();
    if (rulePopoverTrigger === trigger && openRulePopoverItemId.value === itemId && !rulePopoverHasScrolled) {
      positionRulePopover(item.id, trigger);
    }
  }

  function onScroll() {
    if (openRulePopoverItemId.value !== null && Math.abs(window.scrollY - rulePopoverOpenedAtScrollY) > 0.5) {
      rulePopoverHasScrolled = true;
    }
  }

  watch(activeTab, () => closeRulePopover());
  onMounted(() => {
    window.addEventListener("scroll", onScroll);
    window.addEventListener("resize", positionOpenRulePopover);
    window.addEventListener("click", onRulePopoverDocumentClick);
    window.addEventListener("keydown", onRulePopoverKeydown);
  });
  onBeforeUnmount(() => {
    disposed = true;
    closeRulePopover();
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", positionOpenRulePopover);
    window.removeEventListener("click", onRulePopoverDocumentClick);
    window.removeEventListener("keydown", onRulePopoverKeydown);
  });

  return { rulePopoverId, rulePopoverState, openRulePopoverItemId, onRulePopoverClick };
}
