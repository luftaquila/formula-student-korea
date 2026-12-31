// 기록 파일명과 무선 세션의 이벤트명은 같은 치환 규칙을 사용한다.
export function normalizeRecordName(name) {
  return name.trim().replace(/[/\\:*?"<>|']/g, ".");
}

export function matchesWirelessSelection(session, entry, eventName, record) {
  if (!entry || !session?.team || session.team.id !== entry.id || session.team.num !== entry.num) return false;
  if (session.event_name !== normalizeRecordName(eventName)) return false;
  return !record || (
    record.num === entry.num &&
    record.name === session.saved_record_name &&
    record.rowid === session.saved_record_rowid
  );
}
