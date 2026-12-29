export function createEmailStore({ db }) {
  /* ============================================
   Config
   ============================================ */
  function getConfig(key) {
    return db.prepare("SELECT value FROM config WHERE key = ?").get(key)?.value || "";
  }

  function getAllConfig() {
    return db.prepare("SELECT key, value FROM config").all();
  }

  function deliveredMessageId(key) {
    return db.prepare("SELECT message_id FROM email_delivery WHERE delivery_key = ?").get(key)?.message_id;
  }

  function rememberDelivery(key, messageId) {
    db.prepare(`INSERT INTO email_delivery (delivery_key, message_id) VALUES (?, ?)
      ON CONFLICT(delivery_key) DO UPDATE SET message_id = excluded.message_id
      WHERE email_delivery.message_id IS NULL`).run(key, messageId);
  }

  function logDelivery({ subject, recipient, htmlContent, source, sentBy }, result) {
    db.prepare(`INSERT INTO email_log
      (subject, recipient, status, message_id, error, html_content, source, sent_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      subject, recipient, result.ok ? "sent" : "error", result.messageId ?? null,
      result.uncertain ? `전송 결과 미확인 (${result.error})` : result.error ?? null,
      htmlContent, source, sentBy,
    );
  }

  return { getConfig, getAllConfig, deliveredMessageId, rememberDelivery, logDelivery };
}
