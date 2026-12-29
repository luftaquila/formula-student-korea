import { ref } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";

export function usePublication(year, { read, write, error, success }) {
  const enabled = ref(null);
  const loading = ref(false);
  const requests = createLatestRequest();

  function reset() {
    requests.invalidate();
    loading.value = false;
    enabled.value = null;
  }

  function accept(state) {
    if (state?.year !== year.value || typeof state.enabled !== "boolean") return false;
    requests.invalidate();
    enabled.value = state.enabled;
    loading.value = false;
    return true;
  }

  async function request(value) {
    const target = year.value;
    const current = requests.begin();
    const changing = value !== undefined;
    loading.value = true;
    try {
      const state = await (changing ? write(target, value) : read(target));
      if (!current() || year.value !== target) return;
      if (!accept(state)) throw new Error("Invalid publication response");
      if (changing) success(state.enabled
        ? `${target}년 성적표를 공개했습니다.` : `${target}년 성적표 공개를 중지했습니다.`);
    } catch {
      if (!current() || year.value !== target) return;
      reset();
      error(changing ? "공개 상태를 변경할 수 없습니다." : "공개 상태를 가져올 수 없습니다.");
      // A failed write response cannot tell us whether the server committed it.
      if (changing) await request();
    }
  }

  return { enabled, loading, accept, reset, load: () => request(), toggle: value => request(value) };
}
