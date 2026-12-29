const invalid = { error: "유효하지 않은 값입니다." };

function text(value, isStatus = false) {
  if (value === null) return { value: null };
  if (typeof value !== "string") return invalid;
  value = value.trim() || null;
  if (isStatus && value && !["DNS", "DNF", "DSQ"].includes(value)) {
    return { error: "올바르지 않은 상태값입니다. (DNS, DNF, DSQ 또는 비움)" };
  }
  if (value?.length > 100) return { error: "드라이버 이름은 100자 이하여야 합니다." };
  return { value };
}

function numeric(value, { integer = false, signed = false } = {}) {
  if (value === null || value === "") return { value: null };
  if (typeof value === "string" && value.trim()) value = Number(value);
  if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value))) return invalid;
  if (!signed && value < 0) return { error: "값은 음수일 수 없습니다." };
  return { value };
}

function toggle(value) {
  if (![0, 1, "0", "1", false, true].includes(value)) {
    return { error: "토글 값은 0 또는 1이어야 합니다.", reason: "invalid_toggle_value" };
  }
  return { value: Number(value) };
}

const countOrMillis = value => numeric(value, { integer: true });
const fields = {
  status: value => text(value, true),
  driver1_name: text,
  driver1_time: countOrMillis,
  driver1_start_delay: countOrMillis,
  driver1_cones: countOrMillis,
  driver1_oc: countOrMillis,
  driver1_penalty: numeric,
  driver_change_time: countOrMillis,
  driver2_name: text,
  driver2_time: countOrMillis,
  driver2_start_delay: countOrMillis,
  driver2_cones: countOrMillis,
  driver2_oc: countOrMillis,
  driver2_penalty: numeric,
  fuel_consumed: numeric,
  fuel_extra: numeric,
  electric_net_energy: value => numeric(value, { signed: true }),
  energy_dsq: toggle,
  qualified: toggle,
};

// Build SQL only from the static list above, never from the submitted key.
const updates = new Map(Object.entries(fields).map(([column, parse]) => [column, {
  parse,
  sql: `UPDATE score_endurance SET ${column} = ? WHERE year = ? AND team_num = ?`,
}]));

export function enduranceUpdate(field, value) {
  const update = updates.get(field);
  if (!update) return { error: "허용되지 않는 필드입니다." };
  return { sql: update.sql, ...update.parse(value) };
}
