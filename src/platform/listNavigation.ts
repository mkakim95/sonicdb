export function navigateSqlRow(
  event: KeyboardEvent,
  open: () => void,
  copy: () => void,
) {
  const row = event.currentTarget as HTMLElement;
  if (event.target !== row) return;
  const rows = Array.from(
    row.parentElement?.querySelectorAll<HTMLElement>(":scope > li") ?? [],
  );
  const i = rows.indexOf(row);
  if (event.key === "ArrowDown" || event.key === "ArrowUp")
    rows[
      Math.min(
        rows.length - 1,
        Math.max(0, i + (event.key === "ArrowDown" ? 1 : -1)),
      )
    ]?.focus();
  else if (event.key === "Enter") open();
  else if (event.key.toLowerCase() === "c" && (event.metaKey || event.ctrlKey))
    copy();
  else return;
  event.preventDefault();
}
export function elapsedTime(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
