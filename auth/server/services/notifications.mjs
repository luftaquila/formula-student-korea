import { sendInternalEmail } from "../../../shared/server/email-client.mjs";
import { escapeHtml } from "../../../shared/common/escape-html.js";

export function createNotificationService({ logger, site, fetchFn }) {
  const siteName = escapeHtml(site.name);
  const shortName = escapeHtml(site.shortName);

  async function notifyNewUser(emails) {
    // A deployment without the email feature has no delivery service to call.
    if (!site.has("email")) return;
    const recipients = Array.isArray(emails) ? emails : [emails];
    const url = escapeHtml(site.publicUrl);
    const result = await sendInternalEmail({
      subject: `[${site.shortName}] 계정 등록 완료`,
      htmlContent:
        `<h2 style="margin:0 0 16px;font-size:20px">${siteName} Service Hub 계정이 등록되었습니다.</h2>` +
        `<p style="margin:0;font-size:14px;line-height:1.6">Google 계정으로 <a href="${url}">${shortName} Service Hub</a>에 로그인하여 서비스를 이용하세요.</p>`,
      recipients, source: "auth",
    }, fetchFn);
    if (!result.ok) logger.warn(null, "email.notify", { ...result, emails });
  }

  return { notifyNewUser };
}
