import { onScopeDispose, ref, watch } from "vue";
import { createLatestRequest } from "../../../../../../shared/browser/latest-request.js";
import { useYearScope } from "../../../../../../shared/browser/useYearScope.js";

export function useTemplateImport(year, { replace, link, confirm, success, error, reload }) {
  const captureYear = useYearScope(year);
  const request = createLatestRequest();
  const importing = ref(false);
  watch(year, () => { importing.value = false; }, { flush: "sync" });
  onScopeDispose(request.invalidate);

  function select(referencesOnly) {
    const target = captureYear();
    const pending = request.begin();
    const current = () => target.current() && pending();
    return async file => {
      if (!file || !current() || importing.value) return;
      try {
        const data = JSON.parse(await file.text());
        if (!current()) return;
        if (!Array.isArray(data)) throw new Error("JSON 배열이 아닙니다.");
        const scope = referencesOnly
          ? "문항의 규정 연결만 갱신합니다. 템플릿과 답변은 유지됩니다."
          : "기존 템플릿과 연결된 답변·메모·검차 결과를 모두 삭제하고 교체합니다.";
        if (!confirm(`${target.year}년 검차표에 ‘${file.name}’ 파일을 가져옵니다.\n${scope}\n계속하시겠습니까?`)) return;
        if (!current()) return;
        importing.value = true;
        if (referencesOnly) {
          const result = await link(target.year, data);
          if (!current()) return;
          const count = Object.values(result.counts).reduce((sum, value) => sum + value, 0);
          success(`규정 연결 ${count}건을 가져왔습니다.`);
        } else {
          await replace(target.year, data);
          if (!current()) return;
          success("템플릿을 가져왔습니다.");
        }
        await reload(referencesOnly);
      } catch (e) {
        if (current()) error(e.message || "가져오기에 실패했습니다.");
      } finally {
        if (current()) importing.value = false;
      }
    };
  }

  function chooseFile(referencesOnly) {
    if (importing.value) return;
    const read = select(referencesOnly);
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = () => read(input.files?.[0]);
    input.click();
  }

  return { importing, chooseFile, select };
}
