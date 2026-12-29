const MiB = 1024 * 1024;

export function extensions(value) {
  return [...new Set((value || "").split(",")
    .map(ext => ext.trim().toLowerCase().replace(/^\./, ""))
    .filter(Boolean))];
}

// Only the set of extensions affects acceptance. Order and spelling do not.
export function filePolicy(session) {
  return {
    max_file_size: session.max_file_size,
    allowed_extensions: extensions(session.allowed_extensions).sort().join(","),
  };
}

export function sessionPolicy(body, normalizeTimestamp) {
  const { name, notice = "", start_at, end_at, late_end_at, teams } = body;
  if (typeof name !== "string" || !name.trim()) return { error: "세션 이름을 입력하세요." };
  if (notice != null && typeof notice !== "string") return { error: "안내문을 확인하세요." };
  if (!start_at || !end_at) return { error: "시간을 모두 입력하세요." };
  const start = normalizeTimestamp(start_at);
  const end = normalizeTimestamp(end_at);
  if (!start || !end) return { error: "날짜 형식이 올바르지 않습니다." };
  const late = late_end_at ? normalizeTimestamp(late_end_at) : "";
  if (late_end_at && !late) return { error: "지연 제출 마감 날짜 형식이 올바르지 않습니다." };
  if (end <= start) return { error: "제출 마감은 시작 이후여야 합니다." };
  if (late && late < end) return { error: "지각 마감은 제출 마감 이후여야 합니다." };

  if (!Array.isArray(teams) || !teams.length) return { error: "대상 팀을 선택하세요." };
  if (!teams.every(t => Number.isSafeInteger(t) && t > 0)) {
    return { error: "올바르지 않은 팀 번호가 포함되어 있습니다." };
  }
  if (new Set(teams).size !== teams.length) return { error: "대상 팀 번호가 중복되었습니다." };
  const raw = body.max_file_size ?? 50 * MiB;
  const maxSize = typeof raw === "string" ? Number(raw) : raw;
  if (!Number.isInteger(maxSize) || maxSize <= 0 || maxSize > 500 * MiB) {
    return { error: "올바르지 않은 파일 크기 제한입니다 (최대 500MB)." };
  }
  if (body.allowed_extensions != null && typeof body.allowed_extensions !== "string") {
    return { error: "허용 확장자를 확인하세요." };
  }
  return {
    name: name.trim(), notice: notice || "", start, end, late, teams, maxSize,
    exts: extensions(body.allowed_extensions).join(","),
  };
}
