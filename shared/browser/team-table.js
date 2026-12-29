export function teamRows(entries) {
  return Object.entries(entries).map(([num, entry]) => ({ num: Number(num), ...entry }));
}

export function teamLabel(entry) {
  return `${entry?.univ || ""} ${entry?.team || ""}`;
}

export function teamMatches(query) {
  const term = query.toLowerCase();
  return entry => String(entry.num).includes(term)
    || (entry.univ || "").toLowerCase().includes(term)
    || (entry.team || "").toLowerCase().includes(term);
}

function sortValue(row, key, entries) {
  const num = row.num ?? row.team_num;
  const entry = entries ? entries[num] : row;
  if (key === "team") return teamLabel(entry).toLowerCase();
  if (key === "type") return (entry?.type || "").toLowerCase();
  return num;
}

// A zero result leaves the tie-break (stable order or number) to each table.
export function compareTeamRows(a, b, key, order, entries) {
  const left = sortValue(a, key, entries);
  const right = sortValue(b, key, entries);
  const direction = order === "desc" ? -1 : 1;
  return left < right ? -direction : left > right ? direction : 0;
}
