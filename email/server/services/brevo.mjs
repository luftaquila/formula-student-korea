import { PROVIDER_TIMEOUT_MS, QUOTA_TIMEOUT_MS } from "../../../shared/server/email-client.mjs";
import { BREVO_API_BASE } from "../constants.mjs";

// A UUIDv8 derived from the receipt key stays the same after a lost response or restart.
function idempotencyKey(key) {
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

export function createBrevo({ fetchFn, site }) {
  async function readCredits(apiKey) {
    const response = await fetchFn(`${BREVO_API_BASE}/account`, {
      headers: { "api-key": apiKey, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`Brevo API 오류 (${response.status})`);
    }
    const data = await response.json();
    const plan = Array.isArray(data?.plan)
      && data.plan.find(row => row?.type === "free" && row.creditsType === "sendLimit");
    if (!Number.isSafeInteger(plan?.credits) || plan.credits < 0) {
      throw new Error("Brevo 잔여량 응답이 올바르지 않습니다.");
    }
    return plan.credits;
  }

  async function send({ apiKey, senderName, senderEmail, subject, htmlContent, recipient, deliveryKey }) {
    const wrappedHtml = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
<body style="margin:0;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#333333;background-color:#ffffff;">
${htmlContent}
</body></html>`;

    try {
      const response = await fetchFn(`${BREVO_API_BASE}/smtp/email`, {
        method: "POST",
        headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { name: senderName || site.shortName, email: senderEmail },
          to: [{ email: recipient }], subject, htmlContent: wrappedHtml,
          ...(deliveryKey && { headers: { idempotencyKey: idempotencyKey(deliveryKey) } }),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && typeof data?.messageId === "string" && data.messageId.trim()) {
        return { ok: true, messageId: data.messageId };
      }
      const duplicate = deliveryKey && data?.code === "duplicate_parameter";
      const rejected = response.status >= 400 && response.status < 500 && !duplicate;
      return {
        ok: false, uncertain: !rejected, status: rejected ? 400 : 500,
        error: typeof data?.message === "string" ? data.message : `Brevo API 오류 (${response.status})`,
      };
    } catch (cause) {
      return { ok: false, uncertain: true, status: 500, error: cause.message || String(cause) };
    }
  }

  return { readCredits, send };
}
