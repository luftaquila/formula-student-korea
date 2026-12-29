// Called inside the same transaction as the session edit. An opening belongs
// to the session. A deadline reminder belongs to one (type, due time) pair.
export function createNotificationSchedule({ db, now, subtractHours }) {
  return function scheduleSessionNotifications(sessionId, start, end) {
    const current = now();
    const rows = db.prepare("SELECT * FROM scheduled_notification WHERE session_id = ?").all(sessionId);
    const insert = db.prepare(
      "INSERT INTO scheduled_notification (session_id, type, scheduled_at) VALUES (?, ?, ?)",
    );
    const opening = rows.find(row => row.type === "session_open");
    if (!opening) {
      insert.run(sessionId, "session_open", start > current ? start : current);
    } else if (!opening.sent && (start > current || opening.scheduled_at > current)) {
      db.prepare("UPDATE scheduled_notification SET scheduled_at = ? WHERE id = ?")
        .run(start > current ? start : current, opening.id);
    }

    for (const hours of [3, 1]) {
      const type = `deadline_${hours}h`;
      const due = subtractHours(end, hours);
      // Preserve attempts, completed recipients and an in-flight worker's ID
      // on a notice/roster edit. Keep past completions for audit.
      db.prepare(`DELETE FROM scheduled_notification
        WHERE session_id = ? AND type = ? AND scheduled_at <> ? AND sent = 0`).run(sessionId, type, due);
      if (due > current && !rows.some(row => row.type === type && row.scheduled_at === due)) {
        insert.run(sessionId, type, due);
      }
    }
  };
}

function recipients(db, single) {
  return db.prepare(`
    SELECT student.email, target.team_num
    FROM session_team target JOIN student_team student
      ON target.team_num = student.team_num AND student.year = ?
    WHERE target.session_id = ?
      ${single ? "AND target.team_num = ? AND student.email = ?" : ""}
      AND (? != 'deadline_1h' OR NOT EXISTS (
      SELECT 1 FROM submission WHERE session_id = target.session_id AND team_num = target.team_num
    )) ORDER BY target.team_num
  `);
}

export function scheduledRecipients(db, notification) {
  return recipients(db, false).all(notification.year, notification.session_id, notification.type);
}

export function recipientCheck(db, notification) {
  const statement = recipients(db, true);
  return (num, email) => statement.get(notification.year, notification.session_id, num, email, notification.type);
}
