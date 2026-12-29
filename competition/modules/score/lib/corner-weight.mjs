// Only this reviewed set of five keys from inspection-template-2026.json has
// assigned roles. Copies preserve the keys, while the local row IDs change.
const roles = [
  ["curb", "item-2026-890", "공차중량"],
  ["fl", "item-2026-897", "FL"],
  ["fr", "item-2026-898", "FR"],
  ["rl", "item-2026-899", "RL"],
  ["rr", "item-2026-900", "RR"],
];

export function resolveCornerWeight(tree) {
  const fields = [];
  for (const category of tree) {
    for (const sub of category.subcategories || []) {
      for (const group of sub.groups || []) {
        for (const item of group.items || []) fields.push({ category, item });
      }
    }
  }
  const keyed = roles.some(([, key]) => fields.some(({ item }) => item.field_key === key));
  const legacy = tree.filter(c => c.name === "코너웨이트");
  if (!keyed && !legacy.length) return null;
  if (!keyed && legacy.length !== 1) throw new Error("Ambiguous corner weight category");

  let category;
  const items = {};
  for (const [role, key, name] of roles) {
    const matches = fields.filter(field => keyed
      ? field.item.field_key === key
      : field.category === legacy[0] && field.item.name === name);
    if (matches.length !== 1) throw new Error(`Expected one corner weight field for ${role}`);
    const [field] = matches;
    const { item } = field;
    category ??= field.category;
    if (field.category !== category || item.answer_type !== "number" || (item.unit && item.unit !== "kg")
      || !Number.isInteger(item.id) || Object.values(items).includes(item.id)) {
      throw new Error(`Invalid corner weight field for ${role}`);
    }
    items[role] = item.id;
  }
  return { categoryId: category.id, items };
}

export function cornerAnswers(items, answers) {
  const teams = {};
  for (const [num, row] of Object.entries(answers)) {
    const values = {};
    for (const [role, id] of Object.entries(items)) {
      if (Object.hasOwn(row, id)) values[role] = row[id];
    }
    if (Object.keys(values).length) teams[num] = values;
  }
  return teams;
}
