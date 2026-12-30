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
    if (latest?.scheduled_at !== notification.scheduled_at) break;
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
    // 발송이 중단돼도 다음 시도에서 같은 수신자에게 다시 보내지 않도록 바로 저장한다.
    delivered.add(email);
    if (remember.run(JSON.stringify([...delivered]), id).changes !== 1) break;
  }

  // 발송 중 예약이 바뀌면 기존 발송 실패만 기록하고 새 예약의 시도 횟수는 유지한다.
  if (current()?.scheduled_at !== notification.scheduled_at) {
    if (failed.length) {
      logger.warn(null, action, {
        error: "partial_send", notificationId: id, scheduledAt: notification.scheduled_at,
        sent: delivered.size, failed,
      }, name);
    }
    return;
  }
  const remaining = scheduledRecipients(db, notification).filter(row => !delivered.has(row.email));
  const attempts = notification.attempts + Number(failed.length > 0);
  const complete = remaining.length === 0;
  const exhausted = !complete && attempts >= MAX_ATTEMPTS;
  db.prepare("UPDATE scheduled_notification SET sent = ?, attempts = ? WHERE id = ?")
    .run(Number(complete || exhausted), attempts, id);
  if (complete) logger.log(null, action, { recipientCount: delivered.size }, name);
  // 발송 도중 마지막 대상이 제출을 마쳐도 이미 발생한 전송 실패는 남긴다.
  if (failed.length) {
    logger.warn(null, action, {
      error: exhausted ? "gave_up_after_max_attempts" : "partial_send",
      ...(failed.some(entry => entry.uncertain) ? { notificationId: id } : {}),
      sent: delivered.size, remaining: remaining.length, attempts, failed,
    }, name);
  }
}
