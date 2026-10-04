export interface SqlFileBinding {
  path: string;
  diskRevision: string;
  savedTextHash: string;
  lineEnding: "lf" | "crlf";
  bom: boolean;
}

export type SqlFileSaveResult =
  | { status: "saved"; file: SqlFileBinding }
  | { status: "cancelled" }
  | { status: "conflict"; reason: "changed" | "missing" | "notRegular" };

export type SqlFileOpenResult =
  | {
      status: "opened";
      text: string;
      file: SqlFileBinding;
      normalizationNotice: boolean;
    }
  | { status: "cancelled" }
  | { status: "alreadyOpen"; path: string };

export function validSqlFileBinding(value: unknown): value is SqlFileBinding {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<SqlFileBinding>;
  return (
    typeof file.path === "string" &&
    file.path.startsWith("/") &&
    !file.path.includes("\0") &&
    /^[a-f0-9]{64}$/.test(file.diskRevision ?? "") &&
    /^[a-f0-9]{64}$/.test(file.savedTextHash ?? "") &&
    (file.lineEnding === "lf" || file.lineEnding === "crlf") &&
    typeof file.bom === "boolean"
  );
}

export async function hashSqlText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function sqlFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export interface SqlFileApi {
  open(occupiedPaths: string[]): Promise<SqlFileOpenResult>;
  save(file: SqlFileBinding, text: string): Promise<SqlFileSaveResult>;
  saveAs(
    suggestedName: string,
    text: string,
    file: SqlFileBinding | null,
    occupiedPaths: string[],
  ): Promise<SqlFileSaveResult>;
}

function desktopOnly() {
  if (!isTauri())
    throw new Error("SQL file dialogs are available in the desktop app.");
}

export const sqlFileApi: SqlFileApi = {
  open: (occupiedPaths) => {
    desktopOnly();
    return invoke("open_sql_file", { occupiedPaths });
  },
  save: (file, text) => {
    desktopOnly();
    return invoke("save_sql_file", { file, text });
  },
  saveAs: (suggestedName, text, file, occupiedPaths) => {
    desktopOnly();
    return invoke("save_sql_file_as", {
      suggestedName,
      text,
      file,
      occupiedPaths,
    });
  },
};
import { isTauri } from "@tauri-apps/api/core";
import { invokeCommand as invoke } from "../ipc/commands";
