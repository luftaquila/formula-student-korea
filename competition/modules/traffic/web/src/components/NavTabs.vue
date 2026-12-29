<script setup>
import { computed } from "vue";
import { useRoute } from "vue-router";
import { useSerialStore } from "../stores/serial";
import { useSSE } from "../composables/useSSE";
import { hasPermission } from "@shared/browser/officialsStore.js";
import { EVENT_TYPE_BY_MODE } from "@shared/common/constants.js";

const route = useRoute();
const serial = useSerialStore();
const { eventModes } = useSSE();

function eventTab(mode, icon) {
  const eventType = EVENT_TYPE_BY_MODE[mode];
  return { id: mode, label: `${icon} ${eventType}`, path: `/${mode}`, eventType };
}

const wiredNavItems = [
  { id: "record", label: "📋 기록", path: "/record" },
  eventTab("accel", "🏎️"),
  eventTab("skidpad", "⏱️"),
  eventTab("autocross", "🚧"),
  eventTab("endurance", "🏁"),
  { id: "scoreboard", label: "📺 전광판", path: "/scoreboard" },
];

const wirelessNavItems = [
  ...wiredNavItems.map(item => ({ ...item, id: `wl-${item.id}`, path: `/wireless${item.path}` })),
  { id: "wl-settings", label: "⚙️ 무선 설정", path: "/wireless/settings", permission: "traffic.manage" },
];

const isWireless = computed(() => route.path.startsWith("/wireless"));

// 유선 모드: 측정 중(green)이면 탭 전환 잠금 — 다른 경기 탭으로 가면 시리얼 콜백이 그 경기로
// 덮여 진행 중인 기록이 어긋나기 때문. 무선 모드는 경기별 콜백·라우팅이 스토어 레벨이라 안전 →
// 잠그지 않는다.
const locked = computed(() => (isWireless.value ? false : serial.green.active));

const navItems = computed(() => {
  const base = isWireless.value ? wirelessNavItems : wiredNavItems;
  return base.filter((item) => (!item.permission || hasPermission(item.permission))
    && (!item.eventType || eventModes.value[item.eventType] !== false));
});
</script>

<template>
  <nav class="nav-tabs">
    <router-link
      v-for="item in navItems"
      :key="item.id"
      :to="locked ? route.path : item.path"
      class="nav-tab"
      :class="{ active: route.path === item.path, disabled: locked }"
    >
      {{ item.label }}
    </router-link>
  </nav>
</template>

<style scoped>
.nav-tabs {
  display: flex;
  gap: 0.25rem;
  background: transparent;
  padding: 0.25rem;
  border-radius: 12px;
}

.nav-tab {
  padding: 0.5rem 1rem;
  color: var(--text-secondary);
  text-decoration: none;
  font-size: 0.875rem;
  font-weight: 500;
  border-radius: 8px;
  border: none;
  background: none;
  transition: all 0.2s ease;
  white-space: nowrap;
}

.nav-tab:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.nav-tab.active {
  color: var(--text-primary);
  font-weight: 700;
  background: var(--bg-tab-active, var(--bg-card));
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16), 0 1px 3px rgba(0, 0, 0, 0.1);
}

.nav-tab.disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.nav-tab.disabled:not(.active):hover {
  background: transparent;
  color: var(--text-secondary);
}

@media (max-width: 768px) {
  .nav-tabs {
    flex-wrap: wrap;
    justify-content: center;
  }

  .nav-tab {
    padding: 0.375rem 0.75rem;
    font-size: 0.8125rem;
  }
}
</style>
