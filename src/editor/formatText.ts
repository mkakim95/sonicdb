import { clickhouse, formatDialect, postgresql, redshift } from "sql-formatter";
import type { Engine } from "../connections/types";

export type FormatTextResult = { formatted: string } | { error: string };

/** Runs in the formatting worker, keeping the parser off the UI thread. */
export function formatSqlText(
  text: string,
  engine: Engine | undefined,
): FormatTextResult {
  try {
    return {
      formatted: formatDialect(text, {
        dialect:
          engine === "clickhouse"
            ? clickhouse
            : engine === "redshift"
              ? redshift
              : postgresql,
        tabWidth: 2,
        keywordCase: "preserve",
        linesBetweenQueries: 1,
      }),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : "";
    return { error: `Could not format this SQL. ${reason}`.trim() };
  }
}
