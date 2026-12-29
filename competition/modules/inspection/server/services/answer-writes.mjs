// Only these fixed column names are interpolated into SQL.
export const ANSWER = Object.freeze({ event: "answer", field: "value", expected: "expectedValue" });
export const MEMO = Object.freeze({ event: "memo", field: "memo", expected: "expectedMemo" });

export function createAnswerWriter({ db, addInspectorForItemEdit }) {
  return db.transaction((spec, { year, teamNum, itemId, value, expected, updatedBy }) => {
    const { event, field } = spec;
    const row = db.prepare(`
      SELECT ${field}, ${event}_updated_at AS updated_at, ${event}_updated_by AS updated_by
      FROM sheet_answer WHERE year = ? AND team_num = ? AND item_id = ?
    `).get(year, teamNum, itemId);
    const current = {
      [field]: row?.[field] ?? "",
      updated_at: row?.updated_at ?? null,
      updated_by: row?.updated_by ?? "",
    };
    // An omitted expectation can only initialize a blank field. A stale
    // same-value retry remains a conflict, even when it would not change data.
    if (current[field] !== (typeof expected === "string" ? expected : "")) return { conflict: true, current };
    if (current[field] === value) return { changed: false, current };
    if (!updatedBy) {
      throw { status: 409, message: "계정 실명을 확인할 수 없어 저장할 수 없습니다. 다시 로그인하세요." };
    }

    const updatedAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO sheet_answer (year, team_num, item_id, ${field}, ${event}_updated_at, ${event}_updated_by)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(year, team_num, item_id) DO UPDATE SET
        ${field} = excluded.${field},
        ${event}_updated_at = excluded.${event}_updated_at,
        ${event}_updated_by = excluded.${event}_updated_by
    `).run(year, teamNum, itemId, value, updatedAt, updatedBy);
    return {
      changed: true,
      current: { [field]: value, updated_at: updatedAt, updated_by: updatedBy },
      inspector: addInspectorForItemEdit({ year, teamNum, itemId, updatedBy }),
    };
  });
}
