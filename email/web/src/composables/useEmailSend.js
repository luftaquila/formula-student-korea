import { reactive, ref, computed } from "vue";
import { isEmailReport } from "../../../../shared/common/email-report.mjs";

export function useEmailSend({ isAdmin, sendEmail, refresh, success, showError }) {
  const showCompose = ref(false);
  const sending = ref(false);
  const compose = reactive({ subject: "", htmlContent: "", recipients: new Set() });
  const feedback = ref("");
  const canSend = computed(() => isAdmin.value && !sending.value
    && compose.subject.trim() && compose.htmlContent.trim() && compose.recipients.size > 0);

  async function handleSend() {
    if (!canSend.value) return;
    const recipients = [...compose.recipients];
    if (!confirm(`${recipients.length}명에게 메일을 전송하시겠습니까?`)) return;
    sending.value = true;
    feedback.value = "";
    try {
      let report;
      try {
        report = await sendEmail({ subject: compose.subject, htmlContent: compose.htmlContent, recipients });
      } catch (cause) {
        if (cause.data?.success === false) report = cause.data;
        else if (cause.status === 400 || cause.status === 503 && cause.data?.code === "EMAIL_REJECTED") {
          showError(cause.message);
          return;
        }
      }
      if (!isEmailReport(report, recipients)) {
        compose.recipients.clear();
        feedback.value = "전송 결과가 불확실해 선택을 해제했습니다. 전송 기록을 확인하세요.";
      } else if (report.failedCount) {
        const failed = report.failedRecipients;
        const uncertain = report.uncertainRecipients.length;
        compose.recipients = new Set(isAdmin.value ? failed : []);
        const retry = compose.recipients.size ? " 거절된 수신자만 다시 선택했습니다." : "";
        feedback.value = `성공 ${report.successCount}명 · 거절 ${failed.length}명 · 결과 미확인 ${uncertain}명.${retry}`;
      } else {
        success(`${report.successCount}명에게 메일이 전송되었습니다.`);
        showCompose.value = false;
        compose.subject = compose.htmlContent = "";
        compose.recipients.clear();
      }
      if (feedback.value) showError(feedback.value);
    } finally {
      sending.value = false;
      await refresh();
    }
  }

  return { showCompose, sending, feedback, compose, canSend, handleSend };
}
