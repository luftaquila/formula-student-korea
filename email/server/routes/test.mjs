import { createSmsClient } from "../../../shared/server/sms-client.mjs";
import { smsTestMessage } from "../../../shared/common/sms-template.mjs";
import { currentCompetitionYear } from "../../../shared/common/competition-year.mjs";
import { escapeHtml } from "../../../shared/common/escape-html.js";

export function registerTestRoutes({ app, logger, getConfig, brevo, reserve, site, smsRequest }) {
  /* ============================================
   Test Email
   ============================================ */
  app.post("/api/test-email", async (req, res) => {
    const { recipient } = req.body;
    if (!recipient) {
      logger.warn(req, "email.test", { error: "recipient 누락" });
      return res.status(400).send("수신자 이메일이 필요합니다.");
    }

    if (getConfig("email_enabled") === "FALSE") {
      logger.warn(req, "email.test", { error: "email_disabled", recipient });
      return res.status(503).send("이메일 전송이 비활성화되어 있습니다.");
    }

    const apiKey = getConfig("brevo_api_key");
    const senderName = getConfig("brevo_sender_name");
    const senderEmail = getConfig("brevo_sender_email");

    if (!apiKey || !senderEmail) {
      logger.warn(req, "email.test", { error: "Brevo 설정 미완료", recipient });
      return res.status(400).send("Brevo API 키 또는 발신자 이메일이 설정되지 않았습니다.");
    }

    const reservation = await reserve(req, apiKey, 1, { source: "test" });
    if (!reservation.settle) {
      logger.warn(req, "email.test", { error: reservation.error, recipient });
      return res.status(reservation.status).send(reservation.message);
    }
    const result = await brevo.send({
      apiKey, senderName, senderEmail, recipient,
      subject: `[${site.shortName}] 이메일 전송 테스트`,
      htmlContent: `<p>이 메일은 ${escapeHtml(site.shortName)} 이메일 서비스의 테스트 메일입니다.</p>`,
    });
    reservation.settle(Number(result.ok || result.uncertain));
    if (!result.ok) {
      logger.warn(req, "email.test", { error: result.error, uncertain: result.uncertain, recipient });
      return res.status(result.status).send(result.uncertain ? "테스트 메일 전송 결과를 확인할 수 없습니다." : result.error);
    }
    logger.log(req, "email.test", { recipient, messageId: result.messageId });
    res.json({ success: true });
  });

  /* ============================================
   Test SMS
   ============================================ */
  app.post("/api/test-sms", async (req, res) => {
    const { recipient } = req.body;
    if (!recipient) {
      logger.warn(req, "sms.test", { error: "recipient 누락" });
      return res.status(400).send("수신자 전화번호가 필요합니다.");
    }

    const sms = createSmsClient({
      smsRequest,
      smsConfig: {
        naver_cloud_access_key: getConfig("naver_cloud_access_key"),
        naver_cloud_secret_key: getConfig("naver_cloud_secret_key"),
        naver_cloud_sms_service_id: getConfig("naver_cloud_sms_service_id"),
        phone_number_sms_sender: getConfig("phone_number_sms_sender"),
      },
    });
    if (!sms.isAvailable()) {
      logger.warn(req, "sms.test", { error: "SMS 설정 미완료", recipient });
      return res.status(400).send("SMS 설정이 완료되지 않았습니다.");
    }
    try {
      const result = await sms.send(recipient, smsTestMessage(site.shortName, currentCompetitionYear()));
      logger.log(req, "sms.test", { recipient, response: result.response });
      res.json({ success: true });
    } catch (cause) {
      logger.warn(req, "sms.test", { recipient, error: cause.message, status: cause.status, code: cause.code });
      res.status(cause.status ? 400 : 500).send("테스트 SMS 전송 중 오류가 발생했습니다.");
    } finally {
      sms.close();
    }
  });
}
