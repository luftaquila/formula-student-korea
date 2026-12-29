// Google profile pictures are the only avatars we render. Accept nothing else so the
// URL that every page embeds in an <img> can only point at Google's image CDN, which
// is also the single host the Caddy img-src allowlist admits.
export function sessionPicture(url) {
  if (typeof url !== "string" || url.length > 512) return "";
  return /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\//i.test(url) ? url : "";
}

export function applicantFields(body) {
  const fields = {};
  for (const key of ["realname", "phone", "affiliation"]) {
    const value = body?.[key];
    if (typeof value !== "string" || !value.trim()) return null;
    fields[key] = value.trim();
  }
  return fields;
}

export function validSelection(ids, { allowEmpty = false } = {}) {
  return Array.isArray(ids) && (allowEmpty || ids.length > 0)
    && ids.every(id => Number.isSafeInteger(id) && id > 0)
    && new Set(ids).size === ids.length;
}

export function validProfileTypes(row) {
  return ["realname", "phone", "affiliation"].every(key =>
    row[key] === undefined || typeof row[key] === "string");
}

export function accountEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export const validEmail = email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
