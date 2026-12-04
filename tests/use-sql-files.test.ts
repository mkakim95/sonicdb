import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { createHash } from "node:crypto";
import { useWorkspace } from "../src/editor/useWorkspace";
import { useSqlFiles } from "../src/editor/useSqlFiles";
import type { SqlFileBinding, SqlFileSaveResult } from "../src/editor/sqlFiles";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const binding = (path: string, saved: string): SqlFileBinding => ({
  path,
  diskRevision: hash(saved),
  savedTextHash: hash(saved),
  lineEnding: "lf",
  bom: false,
});
const workspace = () =>
  useWorkspace((doc = "") => EditorState.create({ doc }), undefined);

describe("SQL file operations", () => {
  it("opens a separate tab and deduplicates the canonical path without replacing edits", async () => {
    const ws = workspace();
    const first = ws.activeId.value;
    const file = binding("/tmp/report.sql", "SELECT 1;");
    const api = {
      open: vi
        .fn()
        .mockResolvedValueOnce({
          status: "opened",
          text: "SELECT 1;",
          file,
          normalizationNotice: false,
        })
        .mockResolvedValueOnce({ status: "alreadyOpen", path: file.path }),
      save: vi.fn(),
      saveAs: vi.fn(),
    };
    const files = useSqlFiles(ws, api);
    await files.open();
    const id = ws.activeId.value;
    expect(id).not.toBe(first);
    expect(ws.getState(id)?.doc.toString()).toBe("SELECT 1;");
    expect(ws.getFile(id)).toEqual(file);
    ws.setText(id, "SELECT 2;");
    ws.activate(first);
    await files.open();
    expect(ws.activeId.value).toBe(id);
    expect(api.open).toHaveBeenNthCalledWith(2, [file.path]);
    expect(ws.getState(id)?.doc.toString()).toBe("SELECT 2;");
    expect(ws.tabs.value).toHaveLength(2);
  });

  it("saves the captured document and tab while the user edits and switches tabs", async () => {
    const ws = workspace();
    const file = binding("/tmp/report.sql", "A");
    const tab = ws.addFile("A", file);
    let finish!: (result: SqlFileSaveResult) => void;
    const api = {
      open: vi.fn(),
      save: vi.fn().mockImplementation(
        () =>
          new Promise<SqlFileSaveResult>((resolve) => {
            finish = resolve;
          }),
      ),
      saveAs: vi.fn(),
    };
    const files = useSqlFiles(ws, api);
    ws.setText(tab.id, "A saved");
    const pending = files.save(tab.id);
    expect(api.save).toHaveBeenCalledWith(file, "A saved");
    ws.setText(tab.id, "B");
    const other = ws.add("other");
    await files.save(tab.id);
    expect(api.save).toHaveBeenCalledTimes(1);
    finish({ status: "saved", file: binding("/tmp/report.sql", "A saved") });
    expect(await pending).toBe(false);
    expect(ws.activeId.value).toBe(other.id);
    expect(ws.getState(tab.id)?.doc.toString()).toBe("B");
    expect(ws.fileDirty(tab.id)).toBe(true);
    expect(ws.fileDirty(other.id)).toBe(false);
  });

  it("saves an Open Data page as SQL without binding the table tab", async () => {
    const ws = workspace();
    const tab = ws.add("SELECT 1;");
    const page = {
      engine: "postgresql",
      nodeId: "t\x1fdb\x1fpublic\x1ft",
      sql: "SELECT 1;",
      size: 100,
      offset: 0,
      filter: "",
      order: "",
    } as const;
    ws.setTable(tab.id, page);
    const api = {
      open: vi.fn(),
      save: vi.fn(),
      saveAs: vi.fn().mockResolvedValue({
        status: "saved",
        file: binding("/tmp/copy.sql", page.sql),
      }),
    };
    const files = useSqlFiles(ws, api);
    expect(await files.save(tab.id)).toBe(true);
    expect(api.saveAs.mock.calls[0][1]).toBe(page.sql);
    expect(ws.getTable(tab.id)).toEqual(page);
    expect(ws.getFile(tab.id)).toBeUndefined();
  });

  it("leaves the binding and dirty state unchanged on conflict or cancellation", async () => {
    const ws = workspace();
    const tab = ws.addFile("A", binding("/tmp/report.sql", "A"));
    ws.setText(tab.id, "B");
    const api = {
      open: vi.fn(),
      save: vi
        .fn()
        .mockResolvedValue({ status: "conflict", reason: "changed" }),
      saveAs: vi.fn().mockResolvedValue({ status: "cancelled" }),
    };
    const files = useSqlFiles(ws, api);
    expect(await files.save(tab.id)).toBe(false);
    expect(files.error.value).toMatch(/changed on disk/i);
    expect(await files.saveAs(tab.id)).toBe(false);
    expect(ws.getFile(tab.id)?.path).toBe("/tmp/report.sql");
    expect(ws.fileDirty(tab.id)).toBe(true);
  });
  it("keeps a restored draft and explains how to authorize its file again", async () => {
    const ws = workspace();
    const tab = ws.addFile("old", binding("/tmp/report.sql", "old"));
    ws.setText(tab.id, "new");
    const files = useSqlFiles(ws, {
      open: vi.fn(),
      save: vi
        .fn()
        .mockRejectedValue(
          "Choose this SQL file again with Open or Save As before saving.",
        ),
      saveAs: vi.fn(),
    });
    expect(await files.save(tab.id)).toBe(false);
    expect(files.error.value).toContain("Open or Save As");
    expect(ws.getState(tab.id)?.doc.toString()).toBe("new");
    expect(ws.fileDirty(tab.id)).toBe(true);
  });
  it("explains when Save As targets a file already open in another tab", async () => {
    const ws = workspace();
    const first = ws.addFile("A", binding("/tmp/one.sql", "A"));
    ws.addFile("B", binding("/tmp/two.sql", "B"));
    const files = useSqlFiles(ws, {
      open: vi.fn(),
      save: vi.fn(),
      saveAs: vi
        .fn()
        .mockRejectedValue("That file is already open in another SQL tab."),
    });
    expect(await files.saveAs(first.id)).toBe(false);
    expect(files.error.value).toMatch(/already open in another SQL tab/i);
    expect(ws.getFile(first.id)?.path).toBe("/tmp/one.sql");
  });
});
