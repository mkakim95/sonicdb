/** Keep counts readable without rounding numeric strings from the backend. */
export function formatCount(value: number | string): string {
  const text = String(value);
  return /^\d+$/.test(text) ? text.replace(/\B(?=(\d{3})+(?!\d))/g, " ") : text;
}

export function formatRows(value: number | string): string {
  return `${formatCount(value)} ${String(value) === "1" ? "row" : "rows"}`;
}

export function formatColumns(value: number): string {
  return `${formatCount(value)} ${value === 1 ? "column" : "columns"}`;
}
