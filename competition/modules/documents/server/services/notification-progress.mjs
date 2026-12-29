import { scheduledRecipients, recipientCheck } from "./notification-schedule.mjs";

const MAX_ATTEMPTS = 5;

export async function deliverScheduled(db, logger, notification, recipients, current, send) {
  const { id, name, type } = notification;
  const action = `schedule.${type}`;
  const delivered = new Set(JSON.parse(notification.sent_recipients || "[]"));
  const failed = [];
  const eligible = recipientCheck(db, notification);
  const remember = db.prepare(`
    UPDATE scheduled_notification SET sent_recipients = ? WHERE id = ? AND sent = 0
  `);
  for (const { email, team_num } of recipients) {
    if (delivered.has(email) || !eligible(team_num, email)) continue;
    const latest = current();
    if (latest?.scheduled_at !== notification.scheduled_at) return;
    let result;
    try {
      result = await send(latest, email, team_num);
    } catch (error) {
      result = { ok: false, error: error.message || String(error) };
    }
    if (!result.ok) {
      if (failed.length < 10) failed.push({
        email, error: result.error || "email_send_rejected", ...(result.uncertain ? { uncertain: true } : {}),
      });
      continue;
    }
    // The next recipient may throw or the process may stop between sends.
    delivered.add(email);
    if (remember.run(JSON.stringify([...delivered]), id).changes !== 1) return;
  }

  // A session (including its target list) may have changed during the send.
  if (current()?.scheduled_at !== notification.scheduled_at) return;
  const remaining = scheduledRecipients(db, notification).filter(row => !delivered.has(row.email));
  const attempts = notification.attempts + Number(failed.length > 0);
  const complete = remaining.length === 0;
  const exhausted = attempts >= MAX_ATTEMPTS;
  db.prepare("UPDATE scheduled_notification SET sent = ?, attempts = ? WHERE id = ?")
    .run(Number(complete || exhausted), attempts, id);
  if (complete) {
    logger.log(null, action, { recipientCount: delivered.size }, name);
  } else if (failed.length) {
    logger.warn(null, action, {
      error: exhausted ? "gave_up_after_max_attempts" : "partial_send",
      ...(failed.some(entry => entry.uncertain) ? { notificationId: id } : {}),
      sent: delivered.size, remaining: remaining.length, attempts, failed,
    }, name);
  }
}
