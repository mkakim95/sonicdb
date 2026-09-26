import { invoke } from "@tauri-apps/api/core";

export interface ClickHouseAnalysis {
  metrics: {
    durationMs: string;
    readRows: string;
    readBytes: string;
    memoryBytes: string;
  } | null;
  metricsPending: boolean;
  metricsNote: string | null;
  plan: string | null;
  planNote: string | null;
}

export const analysisApi = {
  load: (tabId: string, queryId: string) =>
    invoke<ClickHouseAnalysis>("analyze_clickhouse_query", { tabId, queryId }),
};

export function formatByteCount(value: string): string {
  const bytes = BigInt(value);
  if (bytes < 1024n) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  let divisor = 1024n;
  let index = 0;
  while (index < units.length - 1 && bytes >= divisor * 1024n) {
    divisor *= 1024n;
    index++;
  }
  const tenths = (bytes * 10n + divisor / 2n) / divisor;
  return `${tenths / 10n}.${tenths % 10n} ${units[index]}`;
}
