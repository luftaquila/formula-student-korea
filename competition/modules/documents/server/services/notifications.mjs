import { createBackgroundTasks } from "../../../../../shared/server/background-tasks.mjs";
import { scheduledMail, assignmentMail } from "./notification-mail.mjs";
import { deliverScheduled } from "./notification-progress.mjs";
import { scheduledRecipients } from "./notification-schedule.mjs";
import { sendInternalEmail } from "../../../../../shared/server/email-client.mjs";
import { competitionPreparationYears } from "../../../../../shared/common/competition-year.mjs";

export function createDocumentNotifications({ options, site, db, now, fetchEntries, logger, toKST }) {
  const enableNotificationScheduler = options.enableNotificationScheduler !== false;

  const notificationTasks = createBackgroundTasks();

  function sendNotificationEmail(subject, htmlContent, recipient, deliveryId) {
    if (options.sendNotificationEmail) {
      return options.sendNotificationEmail(subject, htmlContent, recipient, deliveryId);
    }
    return sendInternalEmail({
      subject, htmlContent, recipients: [recipient], source: "documents", deliveryId,
    }, options.emailFetch);
  }

  /** 예약 알림 처리 — 1분마다 실행 */
  let schedulerTask = null;

  let notificationDraining = false;

  function processScheduledNotifications() {
    // 재진입 가드: 발송(수신자별 순차 await)이 60초 인터벌을 넘기면 다음
    // tick이 겹쳐 실행돼 같은 sent=0 행을 다시 읽고 중복 발송한다. 한 번에 하나만 돈다.
    if (notificationDraining) return Promise.resolve();
    if (schedulerTask) return schedulerTask;
    schedulerTask = runScheduledNotifications();
    schedulerTask.then(
      () => {
        schedulerTask = null;
      },
      () => {
        schedulerTask = null;
      },
    );
    return schedulerTask;
  }

  async function runScheduledNotifications() {
    try {
      const currentTime = now();
      // Sessions of the current and next year are writable, so their reminders are due
      // now; past-year reminders stay unsent like every other past-year mutation.
      const years = competitionPreparationYears();
      const due = `FROM scheduled_notification sn JOIN session s ON sn.session_id = s.id
        WHERE sn.sent = 0 AND sn.scheduled_at <= ? AND s.year IN (${years.map(() => "?").join(", ")})`;
      const pending = db.prepare(`SELECT sn.id ${due} ORDER BY sn.scheduled_at, sn.id`).all(currentTime, ...years);
      const read = db.prepare(`SELECT sn.*, s.name, s.notice, s.start_at, s.end_at, s.late_end_at, s.year
        ${due} AND sn.id = ?`);

      for (const { id } of pending) {
        // A previous delivery may have yielded to a session edit, even if
        // this notification has no recipients and will complete immediately.
        const current = () => read.get(now(), ...competitionPreparationYears(), id);
        const n = current();
        if (!n) continue;
        try {
          const recipientRows = scheduledRecipients(db, n);
          if (recipientRows.length === 0) {
            const completion = db
              .prepare("UPDATE scheduled_notification SET sent = 1 WHERE id = ? AND sent = 0")
              .run(n.id);
            if (completion.changes !== 1) {
              throw new Error(
                `no-recipient completion updated ${completion.changes} scheduled notifications`,
              );
            }
            logger.log(
              null,
              `schedule.${n.type}`,
              {
                notificationId: n.id,
                sessionId: n.session_id,
                year: n.year,
                type: n.type,
                recipientCount: 0,
                completionReason: "no_recipients",
                before: { sent: Number(n.sent) },
                after: { sent: 1 },
              },
              n.name,
            );
            continue;
          }

          const entries = await fetchEntries(n.year);
          await deliverScheduled(db, logger, n, recipientRows, current, (latest, email, teamNum) => {
            const { subject, htmlContent } = scheduledMail(site, toKST, latest, teamNum, entries);
            // Retries, including a lost HTTP response, reuse the same recipient receipt.
            const deliveryId = `${n.year}:${n.session_id}:${n.type}:${n.id}`;
            return sendNotificationEmail(subject, htmlContent, email, deliveryId);
          });
        } catch (e) {
          logger.warn(
            null,
            `schedule.${n.type}`,
            {
              error: e.message || String(e),
              notificationId: n.id,
              sessionId: n.session_id,
              year: n.year,
              type: n.type,
              phase: "notification_processing",
            },
            n.name,
          );
        }
      }
    } catch (e) {
      // pending 쿼리 등 루프 밖에서 throw하면 setInterval 콜백의 미처리 프라미스 거부가 된다.
      // 구조화 로그로 남기고 스케줄러는 다음 tick에 계속 돈다.
      logger.warn(null, "schedule.run", { error: e.message || String(e) });
    }
  }

  let interval, startup;
  function start() {
    if (!enableNotificationScheduler || notificationDraining || interval) return;
    interval = setInterval(processScheduledNotifications, 60_000);
    startup = setTimeout(processScheduledNotifications, 5000);
    interval.unref?.();
    startup.unref?.();
  }

  /** 계정 할당 시 현재 열린 세션 알림 */
  function launchOpenSessionNotification(req, email, teamNum, year) {
    return notificationTasks.track(notifyOpenSessions(req, email, teamNum, year));
  }

  async function drainNotificationTasks() {
    notificationDraining = true;
    clearInterval(interval);
    clearTimeout(startup);
    if (schedulerTask) await schedulerTask;
    await notificationTasks.drain();
  }

  function hasPendingNotificationTasks() {
    return notificationTasks.hasPendingTasks() || schedulerTask != null;
  }

  async function notifyOpenSessions(req, email, teamNum, year) {
    try {
      const currentTime = now();
      const openSessions = db
        .prepare(
          `SELECT s.id, s.name, s.end_at, s.late_end_at FROM session s
       JOIN session_team st ON s.id = st.session_id
       WHERE st.team_num = ? AND s.year = ? AND s.start_at <= ? AND COALESCE(NULLIF(s.late_end_at, ''), s.end_at) > ?
         AND s.id NOT IN (SELECT session_id FROM submission WHERE team_num = ?)
       ORDER BY COALESCE(NULLIF(s.late_end_at, ''), s.end_at) ASC`,
        )
        .all(teamNum, year, currentTime, currentTime, teamNum);

      if (openSessions.length === 0) return;

      const entries = await fetchEntries(year);
      const { subject, htmlContent } = assignmentMail(site, toKST, openSessions, teamNum, entries);
      const result = await sendNotificationEmail(subject, htmlContent, email);

      if (!result.ok) {
        logger.warn(
          req,
          "student_team.notify",
          {
            error: result.error || "email_send_rejected",
            reason: result.error || "email_send_rejected",
            phase: "recipient_send",
            ...(result.uncertain ? { uncertain: true } : {}),
            recipient: email,
            year,
            team_num: teamNum,
            session_count: openSessions.length,
          },
          email,
        );
      } else {
        logger.log(
          req,
          "student_team.notify",
          {
            recipient: email,
            year,
            team_num: teamNum,
            session_count: openSessions.length,
          },
          email,
        );
      }
    } catch (e) {
      logger.warn(
        req,
        "student_team.notify",
        {
          error: e.message,
          reason: e.message,
          recipient: email,
          year,
          team_num: teamNum,
        },
        email,
      );
    }
  }

  return {
    processScheduledNotifications,
    start,
    launchOpenSessionNotification,
    drainNotificationTasks,
    hasPendingNotificationTasks,
  };
}
