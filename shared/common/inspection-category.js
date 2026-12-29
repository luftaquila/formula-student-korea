// Inspection templates store exclusions by vehicle type name across years.
// A missing or newly introduced type is included unless explicitly listed.
export function categoryAppliesTo(category, typeName) {
  return !typeName || !Array.isArray(category?.excluded_types) || !category.excluded_types.includes(typeName);
}

export function categoryChanges(categories, fromName, toName) {
  const included = [];
  const excluded = [];
  for (const category of categories) {
    const before = categoryAppliesTo(category, fromName);
    const after = categoryAppliesTo(category, toName);
    if (before !== after) (after ? included : excluded).push(category.name);
  }
  return { included, excluded };
}
