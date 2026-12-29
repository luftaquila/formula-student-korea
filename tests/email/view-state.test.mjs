import test from "node:test";
import assert from "node:assert/strict";
import { effectScope, ref } from "vue";
import { useEmailHistory } from "../../email/web/src/composables/useEmailHistory.js";
import { useEmailSend } from "../../email/web/src/composables/useEmailSend.js";

test("a newer filter or post-send refresh owns the history rows, totals, errors and pending state", async t => {
  const requests = [];
  const scope = effectScope();
  t.after(() => scope.stop());
  const history = scope.run(() => useEmailHistory({
    fetchEmails: params => {
      requests.push({ params, ...Promise.withResolvers() });
      return requests.at(-1).promise;
    },
    showError: assert.fail,
  }));
  const page = history.load(2);
  history.logFilter.value = "error";
  const filtered = history.load();
  const refresh = history.load();
  assert.deepEqual(requests[0].params, { limit: 10, offset: 10 });
  assert.deepEqual(requests[2].params, { limit: 10, offset: 0, status: "error" });
  requests[1].reject(new Error("late"));
  await filtered;
  assert.equal(history.logLoading.value, true);
  requests[2].resolve({ rows: [{ id: 4 }], total: 12 });
  await refresh;
  requests[0].resolve({ rows: [{ id: 3 }], total: 15 });
  await page;
  assert.equal(history.logLoading.value, false);
  assert.equal(history.logPage.value, 1);
  assert.equal(history.logTotal.value, 12);
  assert.deepEqual(history.emailLogs.value, [{ id: 4 }]);
});

test("late detail responses cannot reopen a modal or replace a new selection with the same ID", async () => {
  const requests = [];
  const scope = effectScope();
  const history = scope.run(() => useEmailHistory({
    fetchEmail: () => {
      requests.push(Promise.withResolvers());
      return requests.at(-1).promise;
    },
    showError: assert.fail,
  }));
  const first = history.openLogDetail({ id: 1 });
  history.closeDetail();
  requests[0].resolve({ id: 1 });
  await first;
  assert.equal(history.selectedLog.value, null);
  const old = history.openLogDetail({ id: 2 });
  const failed = history.openLogDetail({ id: 3 });
  const latest = history.openLogDetail({ id: 2 });
  requests[3].resolve({ id: 2, html_content: "latest" });
  await latest;
  requests[2].reject(new Error("late"));
  requests[1].resolve({ id: 2, html_content: "stale" });
  await Promise.all([old, failed]);
  assert.equal(history.selectedLog.value.html_content, "latest");
  const unmounted = history.openLogDetail({ id: 5 });
  scope.stop();
  requests[4].reject(new Error("unmounted"));
  await unmounted;
});

test("partial delivery keeps the draft, retries only explicit rejections and clears everything on success", async t => {
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  const sent = [];
  const feedback = [];
  let refreshed = 0;
  const targets = ["ok@test.invalid", "no@test.invalid", "lost@test.invalid"];
  const isAdmin = ref(true);
  const form = useEmailSend({
    isAdmin, showError: msg => feedback.push(msg), success: msg => feedback.push(msg), refresh: () => refreshed++,
    sendEmail: async payload => {
      sent.push(payload);
      const partial = sent.length === 1;
      return {
        success: true, successCount: 1, failedCount: partial ? 2 : 0, messageId: "ok",
        failedRecipients: partial ? [targets[1]] : [], uncertainRecipients: partial ? [targets[2]] : [],
      };
    },
  });
  form.showCompose.value = true;
  Object.assign(form.compose, { subject: "subject", htmlContent: "content", recipients: new Set(targets) });
  await form.handleSend();
  assert.equal(form.showCompose.value, true);
  assert.match(form.feedback.value, /성공 1명.*거절 1명.*미확인 1명/);
  assert.deepEqual([...form.compose.recipients], [targets[1]]);
  assert.equal(form.compose.htmlContent, "content");
  isAdmin.value = false;
  await form.handleSend();
  assert.equal(sent.length, 1);
  isAdmin.value = true;
  await form.handleSend();
  assert.deepEqual(sent[1].recipients, [targets[1]]);
  assert.equal(refreshed, 2);
  assert.equal(form.showCompose.value, false);
  assert.equal(form.compose.htmlContent, "");
  assert.equal(form.compose.recipients.size, 0);
});

test("network loss and contradictory counts prevent blind resends", async t => {
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  for (const sendEmail of [
    async () => { throw new Error("network"); },
    async () => ({ success: true, successCount: 1, failedCount: 1, messageId: "ok", failedRecipients: ["a"], uncertainRecipients: [] }),
  ]) {
    const form = useEmailSend({
      isAdmin: ref(true), sendEmail, success: assert.fail, showError: () => {}, refresh: () => {},
    });
    Object.assign(form.compose, { subject: "subject", htmlContent: "content", recipients: new Set(["a"]) });
    await form.handleSend();
    assert.equal(form.compose.recipients.size, 0);
    assert.equal(form.compose.subject, "subject");
    assert.match(form.feedback.value, /불확실/);
  }
});
