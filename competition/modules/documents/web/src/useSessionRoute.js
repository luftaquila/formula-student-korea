import { onUnmounted } from "vue";
import { useRoute } from "vue-router";

// The router view is keyed by path. Keep each form and pending callback
// bound to the session it was mounted for, including a back/forward round trip.
export function useSessionRoute() {
  const route = useRoute();
  const { path, params: { id: sessionId } } = route;
  let active = true;
  onUnmounted(() => { active = false; });
  return { sessionId, isCurrent: () => active && route.path === path };
}
