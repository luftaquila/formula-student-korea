// A malformed report cannot establish which addresses are safe to retry.
export function isEmailReport(report, recipients) {
  if (!report || !Array.isArray(report.failedRecipients) || !Array.isArray(report.uncertainRecipients)) return false;
  const { success, successCount, failedCount, messageId } = report;
  if (!Number.isSafeInteger(successCount) || successCount < 0 || successCount > recipients.length
    || success !== (successCount > 0) || failedCount !== recipients.length - successCount
    || (success && (typeof messageId !== "string" || !messageId.trim()))) return false;
  const failures = [...report.failedRecipients, ...report.uncertainRecipients];
  const targets = new Set(recipients);
  return failures.length === failedCount && new Set(failures).size === failedCount
    && failures.every(address => targets.has(address));
}
