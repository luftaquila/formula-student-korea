const columns = { num: "number", univ: "university", team: "name", type: "vehicleTypeId" };

export function editEntry(entry, field, raw) {
  const key = columns[field];
  const before = field === "type" ? entry.vehicleTypeId ?? null : entry[field];
  let value = raw;
  if (field === "num") {
    value = Number(raw);
    if (!value) return null;
  } else if (field === "type") {
    value = raw === "" ? null : Number(raw);
    if (value != null && (!Number.isInteger(value) || value < 1)) return null;
  }
  if (before === value) return null;
  return { id: entry.id, patch: { [key]: value, expected: { [key]: before } } };
}
