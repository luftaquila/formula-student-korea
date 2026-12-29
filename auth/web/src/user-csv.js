const header = "email,name,role,realname,phone,affiliation,grants";

function csvCell(value) {
  const text = String(value ?? "");
  // Names and affiliations can come from applicants. Keep formula-like values literal.
  const prefix = /^[\t\r\n]|^\s*[=+@-]/.test(text) ? "'" : "";
  return `"${prefix}${text.replaceAll('"', '""')}"`;
}

export function serializeUsers(users) {
  const rows = users.map(user => [
    user.email, user.name, user.role, user.realname, user.phone, user.affiliation,
    (user.grants || []).join(";"),
  ].map(csvCell).join(","));
  return "\uFEFF" + [header, ...rows].join("\n");
}

function parseRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let closed = false;
  for (let index = text.startsWith("\uFEFF") ? 1 : 0; index <= text.length; index++) {
    const c = text[index];
    if (quoted) {
      if (c === undefined) throw new Error("CSV 따옴표가 닫히지 않았습니다.");
      if (c !== '"') field += c;
      else if (text[index + 1] === '"') { field += '"'; index++; }
      else { quoted = false; closed = true; }
    } else if (c === "," || c === "\r" || c === "\n" || c === undefined) {
      row.push(field);
      field = "";
      closed = false;
      if (c !== ",") {
        if (row.some(value => value.trim())) rows.push(row);
        row = [];
        if (c === "\r" && text[index + 1] === "\n") index++;
      }
    } else if (closed) {
      if (c !== " " && c !== "\t") throw new Error("CSV 열 구분자가 올바르지 않습니다.");
    } else if (c === '"' && field === "") {
      quoted = true;
    } else {
      field += c;
    }
  }
  return rows;
}

export function parseUsers(text) {
  const rows = parseRows(text);
  if (rows.length === 0) throw new Error("CSV 파일이 비어있습니다.");
  if (rows[0][0].trim().toLowerCase() === "email") rows.shift();
  const users = [];
  // Display names come from OAuth. Older exports can omit the grants column.
  for (const [email, , role, realname, phone, affiliation, grants = ""] of rows) {
    if (!email.trim()) continue;
    users.push({
      email: email.trim(), role: role?.trim() || "official", realname: realname?.trim() || "",
      phone: phone?.trim() || "", affiliation: affiliation?.trim() || "",
      grants: grants.split(";").map(key => key.trim()).filter(Boolean),
    });
  }
  if (!users.length) throw new Error("추가할 사용자가 없습니다.");
  return users;
}

export function importSummary({ added, skipped, errors }) {
  const parts = [`${added}명 추가`];
  if (skipped > 0) parts.push(`${skipped}명 중복`);
  if (errors.length > 0) parts.push(`${errors.length}건 오류`);
  return parts.join(", ");
}
