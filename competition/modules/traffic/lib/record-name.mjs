// Event names and record files share the same path-safe spelling.
export function normalizeRecordName(name) {
  return name.trim().replace(/[/\\:*?"<>|']/g, ".");
}
