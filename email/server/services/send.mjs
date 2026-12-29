import { createHash } from "node:crypto";
import { SEND_CONCURRENCY } from "../../../shared/server/email-client.mjs";

async function sendBatch(brevo, message, recipients) {
  const results = new Array(recipients.length);
  let next = 0;
  async function worker() {
    while (next < recipients.length) {
      const index = next++;
      results[index] = await brevo.send({ ...message, recipient: recipients[index] });
    }
  }
  await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, recipients.length) }, worker));
  return results;
}

function summarize(results, recipients) {
  const failedRecipients = [];
  const uncertainRecipients = [];
  let messageId = null;
  let successCount = 0;
  for (const [i, result] of results.entries()) {
    if (result.ok) {
      messageId = result.messageId;
      successCount++;
    } else if (result.uncertain) uncertainRecipients.push(recipients[i]);
    else failedRecipients.push(recipients[i]);
  }
  return {
    success: successCount > 0, messageId, successCount,
    failedCount: recipients.length - successCount, failedRecipients, uncertainRecipients,
  };
}

export function createEmailService({ brevo, quota, logger, store, dbRun }) {
  const { getConfig, deliveredMessageId, rememberDelivery, logDelivery } = store;
  const inFlight = new Set();

  async function reserve(req, apiKey, count, detail) {
    let reservation;
    try {
      reservation = await quota.reserve(apiKey, count);
      if (!reservation.settle) {
        return {
          status: 400, error: "quota_exceeded", remaining: reservation.remaining,
          message: `전송 가능한 메일 수(${reservation.remaining}건)가 수신자 수(${count}명)보다 적습니다.`,
        };
      }
      if (getConfig("brevo_api_key") !== apiKey || getConfig("email_enabled") === "FALSE") {
        reservation.settle(0);
        return { status: 503, error: "configuration_changed", message: "메일 설정이 변경되었습니다." };
      }
      return reservation;
    } catch (cause) {
      reservation?.settle?.(0);
      logger.warn(req, "email.quota_check", { ...detail, error: cause.message });
      return { status: 503, error: "quota_unavailable", message: "발송 잔여량을 확인할 수 없습니다." };
    }
  }

  async function sendEmail(req, res, { subject, htmlContent, recipients, source, deliveryId, internal = false }) {
    const detail = { subject, source, recipientCount: recipients.length, deliveryId };
    function reject(status, error, message, additional = {}) {
      logger.warn(req, "email.send", { ...detail, ...additional, error });
      if (internal || status === 503) return res.status(status).json({ code: "EMAIL_REJECTED", message });
      return res.status(status).send(message);
    }

    const apiKey = getConfig("brevo_api_key");
    const senderName = getConfig("brevo_sender_name");
    const senderEmail = getConfig("brevo_sender_email");
    if (getConfig("email_enabled") === "FALSE") {
      return reject(503, "email_disabled", "이메일 전송이 비활성화되어 있습니다.");
    }
    if (!apiKey || !senderEmail) {
      return reject(400, "Brevo 설정 미완료", "Brevo API 키 또는 발신자 이메일이 설정되지 않았습니다.");
    }

    // Only scheduled, single-recipient internal requests have a delivery ID.
    const key = deliveryId && createHash("sha256")
      .update(JSON.stringify([source, deliveryId, recipients[0]])).digest("hex");
    if (key) {
      const receipt = dbRun(() => deliveredMessageId(key));
      if (!receipt.success) return logger.dbFailure(req, res, receipt, "email.receipt", deliveryId);
      if (receipt.result) return res.json(summarize([{ ok: true, messageId: receipt.result }], recipients));
      if (inFlight.has(key)) {
        logger.warn(req, "email.send", { ...detail, error: "delivery_in_progress" });
        return res.status(409).json({ code: "EMAIL_DELIVERY_UNKNOWN", message: "기존 전송이 진행 중입니다." });
      }
      inFlight.add(key);
    }
    let results, summary;
    try {
      const reservation = await reserve(req, apiKey, recipients.length, detail);
      if (!reservation.settle) {
        return reject(reservation.status, reservation.error, reservation.message, { remaining: reservation.remaining });
      }
      results = await sendBatch(brevo, { apiKey, senderName, senderEmail, subject, htmlContent, deliveryKey: key }, recipients);
      summary = summarize(results, recipients);
      reservation.settle(summary.successCount + summary.uncertainRecipients.length);
      if (key && summary.success) {
        const saved = dbRun(() => rememberDelivery(key, summary.messageId));
        if (!saved.success) logger.warn(req, "email.receipt", {
          ...detail, error: saved.internalError || saved.error,
        });
      }
    } finally {
      if (key) inFlight.delete(key);
    }

    const sentBy = req.user?.email || null;
    for (const [i, result] of results.entries()) {
      const recipient = recipients[i];
      const logged = dbRun(() => logDelivery({ subject, recipient, htmlContent, source, sentBy }, result));
      if (!logged.success) logger.warn(req, "email.log_insert", {
        ...detail, recipient, error: logged.internalError || logged.error,
      });
    }

    if (summary.failedCount) {
      const last = results.findLast(result => !result.ok);
      const failed = results.flatMap((result, i) => result.ok ? [] : [{
        recipient: recipients[i], error: result.error, uncertain: result.uncertain,
      }]).slice(0, 10);
      logger.warn(req, summary.success ? "email.send_partial" : "email.send", {
        ...detail, error: last.error, failed, successCount: summary.successCount, failedCount: summary.failedCount,
      });
      if (!summary.success) {
        const uncertain = summary.uncertainRecipients.length > 0;
        return res.status(last.status).json({
          ...summary, code: uncertain ? "EMAIL_DELIVERY_UNKNOWN" : "EMAIL_REJECTED",
          message: uncertain ? "일부 전송 결과를 확인할 수 없습니다. 전송 기록을 확인하세요." : last.error,
        });
      }
    }
    if (!internal) logger.log(req, "email.send", {
      ...detail, recipientCount: summary.successCount, messageId: summary.messageId,
    });
    res.json(summary);
  }

  return { reserve, sendEmail };
}
