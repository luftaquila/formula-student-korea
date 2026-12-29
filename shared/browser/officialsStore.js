import { ref, computed } from "vue";
import { PERMISSION_KEYS, permissionFeature } from "../common/access-control.js";
import { hasFeature } from "./site.js";
import { createLatestRequest } from "./latest-request.js";

function displayCookie() {
  return typeof document === "undefined" ? null : document.cookie.match(/(?:^|;\s*)fsk_user=([^;]+)/)?.[1] ?? null;
}

function readDisplay(value) {
  try { return value ? JSON.parse(decodeURIComponent(value)) : null; }
  catch { return null; }
}

const session = createLatestRequest();
let lastCookie = displayCookie();
export const user = ref(readDisplay(lastCookie));
export const isAuthenticated = computed(() => ["student", "official", "admin"].includes(user.value?.role));
export const isStudent = computed(() => user.value?.role === "student");
export const isOfficial = computed(() => user.value?.role === "official" || user.value?.role === "admin");
export const isAdmin = computed(() => user.value?.role === "admin");

export function hasPermission(permission) {
  if (!PERMISSION_KEYS.includes(permission)) return false;
  // A disabled feature has no pages or APIs on this deployment, even for Admins.
  if (!hasFeature(permissionFeature(permission))) return false;
  return user.value?.role === "admin"
    || (user.value?.role === "official" && user.value?.permissions?.includes(permission));
}

export function permissionComputed(permission) {
  return computed(() => hasPermission(permission));
}

export async function refreshUser() {
  const current = session.begin();
  try {
    const response = await fetch("/auth/api/session");
    if (response.status === 200) {
      const snapshot = await response.json();
      if (current() && ["student", "official", "admin"].includes(snapshot?.role)) user.value = snapshot;
    } else if (current() && response.status === 401) user.value = null;
    // Any other status (502/503 from auth) is an outage, not a sign-out: keep the
    // last display snapshot so the navigation does not vanish until it recovers.
  } catch { /* same: retain the last display snapshot during a transient outage */ }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      const cookie = displayCookie();
      if (cookie !== lastCookie) {
        session.invalidate();
        lastCookie = cookie;
        user.value = readDisplay(cookie);
      }
      if (cookie) return refreshUser();
    }
  });
}
