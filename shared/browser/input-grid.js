export function isGridArrow(key) {
  return ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(key);
}

// Rows contain only the controls that the screen allows users to edit.
export function adjacentInput(rows, current, key) {
  const row = rows.findIndex(inputs => inputs.includes(current));
  if (row < 0) return null;
  const column = rows[row].indexOf(current);
  if (key === "ArrowLeft") return rows[row][column - 1] ?? null;
  if (key === "ArrowRight") return rows[row][column + 1] ?? null;
  const step = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
  if (!step) return null;
  for (let index = row + step; index >= 0 && index < rows.length; index += step) {
    if (rows[index][column]) return rows[index][column];
  }
  return null;
}

export function focusAdjacentInput(rows, current, key, selector) {
  const grid = Array.from(rows, row => Array.from(row.querySelectorAll(selector)).filter(
    input => !input.readOnly && input.getClientRects().length > 0,
  ));
  const next = adjacentInput(grid, current, key);
  if (!next) return;
  next.focus();
  next.select();
}
