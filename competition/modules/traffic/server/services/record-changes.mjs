import { RESULT_STATUSES } from "../../../../../shared/common/constants.js";

// Return only whitelisted field names. The legacy scoreboard command toggles
// the current value; penalties still clamp negative corrections to zero.
export function recordChange(field, value, row) {
  switch (field) {
    case "status":
      if (value !== null && !RESULT_STATUSES.includes(value)) {
        return { error: "판정은 DNS, DNF, DSQ 또는 비움이어야 합니다." };
      }
      if (value === null && row.result == null) {
        return { error: "측정시간이 없는 판정 기록은 정상으로 복원할 수 없습니다. 판정 취소를 사용하세요." };
      }
      return { field, value };
    case "result":
      if (value === null && row.status === null) return { error: "정상 기록의 측정시간은 비울 수 없습니다." };
      if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
        return { error: "측정시간은 양의 정수(ms) 또는 비움이어야 합니다." };
      }
      return { field, value };
    case "detail":
      if (value != null && typeof value !== "string") return { error: "상세 기록은 문자열이어야 합니다." };
      return { field, value: value ?? null };
    case "scoreboard":
      return { field, value: row.scoreboard ? 0 : 1 };
    case "cones":
    case "oc": {
      const count = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
      if (!Number.isSafeInteger(count)) return { error: "페널티 횟수는 정수여야 합니다." };
      return { field, value: Math.max(0, count) };
    }
    default:
      return { error: "올바르지 않은 필드입니다." };
  }
}
