function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function teamHeaderHtml(teamNum, entries) {
  const entry = entries[teamNum];
  const label = entry
    ? `#${teamNum} ${escapeHtml(entry.univ)} ${escapeHtml(entry.team)}`
    : `#${teamNum}`;
  return `<p style="margin:0 0 12px;font-size:15px;font-weight:bold;font-style:italic;color:#333">${label}</p>`;
}

export function scheduledMail(site, toKST, n, teamNum, entries) {
  const siteName = escapeHtml(site.name);
  const url = site.publicUrl;
  const deadlineInfo = n.late_end_at
    ? `제출 마감: ${toKST(n.end_at)} (KST)<br>지각 마감: ${toKST(n.late_end_at)} (KST)`
    : `제출 마감: ${toKST(n.end_at)} (KST)`;

  let subject;
  const safeName = escapeHtml(n.name);

  if (n.type === "session_open") subject = `[${site.shortName}] 서류 제출 안내: ${n.name}`;
  else if (n.type === "deadline_3h") subject = `[${site.shortName}] 서류 제출 마감 3시간 전: ${n.name}`;
  else if (n.type === "deadline_1h") subject = `[${site.shortName}] 서류 미제출 알림: ${n.name}`;

  const teamHeader = teamHeaderHtml(teamNum, entries);
  let htmlContent;

  if (n.type === "session_open") {
    const noticeHtml = n.notice ? escapeHtml(n.notice).replace(/\n/g, "<br>") : "";
    htmlContent =
      `<h2 style="margin:0 0 16px;font-size:20px">${siteName} 서류 제출 안내</h2>` +
      teamHeader +
      (noticeHtml
        ? `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">${noticeHtml}</p>`
        : "") +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">제출 시작: ${toKST(n.start_at)} (KST)</p>` +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">${deadlineInfo}</p>` +
      `<p style="margin:0;font-size:14px"><a href="${url}/documents">서류 제출 바로가기</a></p>`;
  } else if (n.type === "deadline_3h") {
    htmlContent =
      `<h2 style="margin:0 0 16px;font-size:20px">${siteName} 서류 제출 마감 안내</h2>` +
      teamHeader +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">${safeName} 서류 제출 마감이 3시간 남았습니다.</p>` +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">${deadlineInfo}</p>` +
      `<p style="margin:0 0 8px;font-size:14px"><a href="${url}/documents">서류 제출 바로가기</a></p>` +
      `<p style="margin:0;font-size:12px;color:#888">본 메일은 서류 제출 여부와 관계없이 발송되는 마감 안내 메일입니다.</p>`;
  } else if (n.type === "deadline_1h") {
    htmlContent =
      `<h2 style="margin:0 0 16px;font-size:20px">${siteName} 서류 미제출 알림</h2>` +
      teamHeader +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">${safeName} 서류가 아직 제출되지 않았습니다. 마감까지 1시간 남았습니다.</p>` +
      `<p style="margin:0 0 8px;font-size:14px;line-height:1.6">${deadlineInfo}</p>` +
      `<p style="margin:0;font-size:14px"><a href="${url}/documents">서류 제출 바로가기</a></p>`;
  }

  if (!subject || !htmlContent) throw new Error("Unknown notification type");
  return { subject, htmlContent };
}

export function assignmentMail(site, toKST, openSessions, teamNum, entries) {
  const siteName = escapeHtml(site.name);
  const teamHeader = teamHeaderHtml(teamNum, entries);

  const url = site.publicUrl;
  const sessionList = openSessions
    .map((s) => {
      const safeName = escapeHtml(s.name);
      const deadlines = s.late_end_at
        ? `<li>제출 마감: ${toKST(s.end_at)} (KST)</li><li>지각 마감: ${toKST(s.late_end_at)} (KST)</li>`
        : `<li>제출 마감: ${toKST(s.end_at)} (KST)</li>`;
      return `<li><strong>${safeName}</strong><ul style="margin:4px 0 0;padding-left:20px">${deadlines}</ul></li>`;
    })
    .join("");

  return {
    subject: `[${site.shortName}] 제출 대기 중인 서류가 있습니다`,
    htmlContent: `<h2 style="margin:0 0 16px;font-size:20px">${siteName} 서류 제출 안내</h2>` +
      teamHeader +
      `<p style="margin:0 0 12px;font-size:14px;line-height:1.6">현재 제출 대기 중인 서류 세션이 있습니다.</p>` +
      `<ul style="margin:0 0 16px;padding-left:20px;font-size:14px;line-height:1.8">${sessionList}</ul>` +
      `<p style="margin:0;font-size:14px"><a href="${url}/documents">서류 제출 바로가기</a></p>`,
  };
}
