export function exportTemplate(tree) {
  return tree.map(cat => ({
    name: cat.name,
    remarks: cat.remarks || "",
    pdf_include: cat.pdf_include ?? 1,
    excluded_types: cat.excluded_types || [],
    subcategories: (cat.subcategories || []).map(sub => ({
      name: sub.name,
      pdf_include: sub.pdf_include ?? 1,
      remarks: sub.remarks || "",
      groups: (sub.groups || []).map(grp => ({
        name: grp.name,
        pdf_include: grp.pdf_include ?? 1,
        remarks: grp.remarks || "",
        items: (grp.items || []).map(item => ({
          name: item.name,
          pdf_include: item.pdf_include ?? 1,
          answer_type: item.answer_type || "passfail",
          remarks: item.remarks || "",
          unit: item.unit || "",
          field_key: item.field_key,
          calculation: item.calculation || null,
          rule_refs: item.rule_refs || { status: "needs_review", references: [] },
        })),
      })),
    })),
  }));
}
