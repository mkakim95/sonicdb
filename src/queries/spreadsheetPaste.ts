/** Excel and Numbers put a copied cell range on the plain-text clipboard as
 * tab-separated rows. Quoted cells may themselves contain tabs or newlines. */
export function parseSpreadsheetPaste(text: string): string[][] {
  if (!text) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let state: "start" | "plain" | "quoted" | "afterQuote" = "start";
  let endedOnRowBreak = false;
  const field = () => {
    row.push(value);
    value = "";
    state = "start";
  };
  const endRow = () => {
    field();
    rows.push(row);
    row = [];
    endedOnRowBreak = true;
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (state !== "quoted" && (char === "\n" || char === "\r")) {
      endRow();
      if (char === "\r" && text[index + 1] === "\n") index++;
      continue;
    }
    endedOnRowBreak = false;
    if (state === "start") {
      if (char === "\t") field();
      else if (char === '"') state = "quoted";
      else {
        value += char;
        state = "plain";
      }
    } else if (state === "plain") {
      if (char === "\t") field();
      else value += char;
    } else if (state === "quoted") {
      if (char === '"') {
        if (text[index + 1] === '"') {
          value += '"';
          index++;
        } else state = "afterQuote";
      } else value += char;
    } else if (char === "\t") field();
    else throw new Error("The pasted range has text after a closing quote.");
  }
  if (state === "quoted")
    throw new Error("The pasted range has an unclosed quote.");
  if (!endedOnRowBreak) endRow();
  const width = rows[0]?.length ?? 0;
  if (rows.some((row) => row.length !== width))
    throw new Error(
      "The pasted range has different numbers of cells in its rows.",
    );
  return rows;
}
