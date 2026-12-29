import { isEmailReport } from "../common/email-report.mjs";
import { fetchInternal, serviceUrl } from "./services.mjs";

export const QUOTA_TIMEOUT_MS = 5_000;
export const PROVIDER_TIMEOUT_MS = 10_000;
export const SEND_CONCURRENCY = 5;

export function emailTimeoutMs(count) {
  // One quota lookup, enough waves for all recipients, and HTTP overhead.
  return QUOTA_TIMEOUT_MS + Math.ceil(count / SEND_CONCURRENCY) * PROVIDER_TIMEOUT_MS + 5_000;
}

export async function sendInternalEmail(message, fetchFn = globalThis.fetch) {
  if (!process.env.INTERNAL_SECRET) return { ok: false, error: "INTERNAL_SECRET not configured" };
  const count = message.recipients.length;
  try {
    const response = await fetchInternal(`${serviceUrl("email")}/api/internal/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(emailTimeoutMs(count)),
    }, fetchFn);
    const data = await response.json().catch(() => null);
    if (response.status !== 200) {
      const uncertain = data?.code === "EMAIL_DELIVERY_UNKNOWN"
        || ((response.status < 400 || response.status >= 500) && data?.code !== "EMAIL_REJECTED");
      return { ok: false, uncertain, error: data?.message || `email service ${response.status}` };
    }
    if (!isEmailReport(data, message.recipients) || !data.success) {
      return { ok: false, uncertain: true, error: "invalid email service response" };
    }
    if (data.failedCount) return {
      ok: false, error: "partial_send", uncertain: data.uncertainRecipients.length > 0,
      failedRecipients: data.failedRecipients, uncertainRecipients: data.uncertainRecipients,
    };
    return { ok: true, messageId: data.messageId };
  } catch (error) {
    return { ok: false, uncertain: true, error: error.message || String(error) };
  }
}
