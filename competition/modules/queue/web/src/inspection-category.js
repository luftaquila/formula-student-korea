import { categoryAppliesTo } from "../../../../../shared/common/inspection-category.js";

function normalizedCategoryName(value) {
  return String(value || "").trim().replace(/\s*검차\s*$/, "");
}

export function findInspectionCategory(categories, inspectionName, vehicleType) {
  const expectedName = normalizedCategoryName(inspectionName);
  if (!expectedName || !Array.isArray(categories)) return null;

  const matches = categories.filter((category) => {
    if (normalizedCategoryName(category?.name) !== expectedName) return false;
    return categoryAppliesTo(category, vehicleType);
  });

  return matches.length === 1 ? matches[0] : null;
}
