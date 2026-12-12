import { refuseWorkspaceWrites, storedWorkspace } from "./workspaceStorage";
import type { OpenOutcome } from "../../src/ipc/generated/OpenOutcome";
import type { SqlFileBinding } from "../../src/ipc/generated/SqlFileBinding";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

const modifier = process.platform === "darwin" ? "Meta" : "Control";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const file: SqlFileBinding = {
  path: "/tmp/sonicdb-test/report.sql",
  diskRevision: "a".repeat(64),
  savedTextHash: hash("SELECT 1;"),
  lineEnding: "lf",
  bom: false,
};

async function native(page: Page) {
  await installNativeMock(
    page,
    (binding) => {
      const callbacks: Record<number, (event: unknown) => void> = {};
      const eventHandlers: Record<string, number> = {};
      let nextCallback = 0;
      const state = {
        releaseSave: null as (() => void) | null,
        holdSave: false,
        saves: [] as string[],
        saveBindings: [] as SqlFileBinding[],
        opens: 0,
        openResults: [] as OpenOutcome[],
        executed: 0,
        confirmed: 0,
        saveResult: "saved" as "saved" | "cancelled" | "conflict" | "error",
        saveAsTexts: [] as string[],
        emitClose: () => {
          const callback = callbacks[eventHandlers["request-app-close"]];
          callback?.({ event: "request-app-close", payload: null });
        },
        emitWorkbenchAction: (action: string) =>
          callbacks[eventHandlers["workbench-action"]]?.({
            event: "workbench-action",
            payload: action,
          }),
        emitFileAction: (action: string) => {
          const callback = callbacks[eventHandlers["sql-file-action"]];
          callback?.({ event: "sql-file-action", payload: action });
        },
      };
      Object.assign(window, {
        isTauri: true,
        __fileMock: state,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: (callback: (event: unknown) => void) => {
            const id = ++nextCallback;
            callbacks[id] = callback;
            return id;
          },
          invoke: window.__createNativeInvoke(
            {
              query_safety: () => [],
              confirm_app_close: () => {
                state.confirmed++;
              },
              list_connections: () => [],
              open_sql_file: () => {
                state.opens++;
                return (
                  state.openResults.shift() ?? {
                    status: "opened",
                    text: "SELECT 1;",
                    file: binding,
                    normalizationNotice: false,
                  }
                );
              },
              save_sql_file: async (args) => {
                if (state.holdSave)
                  await new Promise<void>((resolve) => {
                    state.releaseSave = resolve;
                  });
                state.saves.push(String(args.text));
                state.saveBindings.push(args.file);
                if (state.saveResult === "error")
                  throw Error("disk unavailable");
                if (state.saveResult === "cancelled")
                  return { status: "cancelled" };
                if (state.saveResult === "conflict")
                  return { status: "conflict", reason: "changed" };
                const digest = await crypto.subtle.digest(
                  "SHA-256",
                  new TextEncoder().encode(String(args.text)),
                );
                return {
                  status: "saved",
                  file: {
                    ...binding,
                    diskRevision: "c".repeat(64),
                    savedTextHash: Array.from(new Uint8Array(digest), (byte) =>
                      byte.toString(16).padStart(2, "0"),
                    ).join(""),
                  },
                };
              },
              save_sql_file_as: async (args) => {
                state.saveAsTexts.push(String(args.text));
                if (state.saveResult === "cancelled")
                  return { status: "cancelled" };
                const digest = await crypto.subtle.digest(
                  "SHA-256",
                  new TextEncoder().encode(String(args.text)),
                );
                return {
                  status: "saved",
                  file: {
                    ...binding,
                    path: "/tmp/sonicdb-test/copy.sql",
                    savedTextHash: Array.from(new Uint8Array(digest), (byte) =>
                      byte.toString(16).padStart(2, "0"),
                    ).join(""),
                  },
                };
              },
              execute_query: () => {
                state.executed++;
                throw Error("unexpected SQL execution");
              },
            },
            {
              plugins: {
                "plugin:event|listen": (args) => {
                  eventHandlers[String(args.event)] = Number(args.handler);
                  return args.handler;
                },
                "plugin:event|unlisten": () => {},
              },
            },
          ),
        },
      });
    },
    file,
  );
  await page.goto("/");
}

test("Open, edit and Save use file commands without executing SQL", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await expect(page.getByRole("tab", { name: "report.sql" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT 1;",
  );
  await page.getByRole("textbox", { name: "SQL editor" }).fill("SELECT 2;");
  await expect(page.locator(".tab-item.active .file-dirty")).toBeVisible();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .press(`${modifier}+s`);
  await expect(page.locator(".tab-item.active .file-dirty")).toHaveCount(0);
  const state = await page.evaluate(() => (window as any).__fileMock);
  expect(state.saves).toEqual(["SELECT 2;"]);
  expect(state.executed).toBe(0);
});

test("native File menu actions leave another form's editable field alone", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "Connection", exact: true }).click();
  await page.getByRole("menuitem", { name: "PostgreSQL", exact: true }).click();
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.focus();
  await name.press(`${modifier}+s`);
  await page.evaluate(() => (window as any).__fileMock.emitFileAction("save"));
  expect(
    (await page.evaluate(() => (window as any).__fileMock)).saveAsTexts,
  ).toEqual([]);
  await page.getByRole("button", { name: "Cancel" }).click();
});

test("canceled dialogs and a write error keep the SQL draft and file binding", async ({
  page,
}) => {
  await native(page);
  await page.evaluate(() => {
    (window as any).__fileMock.openResults.push({ status: "cancelled" });
  });
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await expect(page.getByRole("tab", { name: "Query 1" })).toHaveCount(1);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page.getByRole("textbox", { name: "SQL editor" }).fill("SELECT draft;");
  await page.evaluate(() => ((window as any).__fileMock.saveResult = "error"));
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .press(`${modifier}+s`);
  await expect(page.getByText(/could not be saved/i)).toBeVisible();
  await expect(page.locator(".tab-item.active .file-dirty")).toBeVisible();
  await page.evaluate(
    () => ((window as any).__fileMock.saveResult = "cancelled"),
  );
  await page
    .getByRole("tab", { name: "report.sql" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Save SQL file as…" }).click();
  await expect(page.getByRole("tab", { name: "report.sql" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT draft;",
  );
  await expect(page.locator(".tab-item.active .file-dirty")).toBeVisible();
  await expect(
    page.getByRole("complementary", { name: "Notifications" }),
  ).toBeHidden();
  expect(
    (await page.evaluate(() => (window as any).__fileMock)).saveAsTexts,
  ).toEqual(["SELECT draft;"]);
});

test("reopening a file preserves its draft while another path with the same name gets a tab", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page.getByRole("textbox", { name: "SQL editor" }).fill("SELECT local;");
  await page.evaluate(() => {
    (window as any).__fileMock.openResults.push({
      status: "alreadyOpen",
      path: "/tmp/sonicdb-test/report.sql",
    });
  });
  await page
    .getByRole("tab", { name: "report.sql" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT local;",
  );
  expect(await page.getByRole("tab", { name: "report.sql" }).count()).toBe(1);

  await page.evaluate(() => {
    (window as any).__fileMock.openResults.push({
      status: "opened",
      text: "SELECT elsewhere;",
      file: {
        path: "/tmp/other/report.sql",
        diskRevision: "e".repeat(64),
        savedTextHash: "f".repeat(64),
        lineEnding: "lf",
        bom: false,
      },
      normalizationNotice: false,
    });
  });
  await page
    .getByRole("tab", { name: "report.sql" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  expect(await page.getByRole("tab", { name: "report.sql" }).count()).toBe(2);
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT elsewhere;",
  );
  await page.getByRole("tab", { name: "report.sql" }).first().click();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT local;",
  );
});

test("dirty file close offers Save, Don't Save and Cancel; a conflict keeps the tab open", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page.getByRole("textbox", { name: "SQL editor" }).fill("SELECT 2;");
  await page.getByRole("button", { name: "Close report.sql" }).click();
  await expect(
    page.getByRole("heading", { name: "Save report.sql?" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("tab", { name: "report.sql" })).toBeVisible();
  await page.evaluate(
    () => ((window as any).__fileMock.saveResult = "conflict"),
  );
  await page.getByRole("button", { name: "Close report.sql" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByRole("dialog").getByText(/changed on disk/i),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: "report.sql" })).toBeVisible();
  await page.getByRole("button", { name: "Don't Save" }).click();
  await expect(page.getByRole("tab", { name: "report.sql" })).toHaveCount(0);
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .press(`${modifier}+Shift+t`);
  await expect(page.getByRole("tab", { name: "report.sql" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT 2;",
  );
});

test("Close all resolves dirty files in order and Cancel stops the remaining queue", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page.getByRole("textbox", { name: "SQL editor" }).fill("SELECT first;");
  await page.evaluate(() => {
    (window as any).__fileMock.openResults.push({
      status: "opened",
      text: "SELECT 2;",
      file: {
        path: "/tmp/sonicdb-test/second.sql",
        diskRevision: "d".repeat(64),
        savedTextHash: "e".repeat(64),
        lineEnding: "lf",
        bom: false,
      },
      normalizationNotice: false,
    });
  });
  await page
    .getByRole("tab", { name: "report.sql" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT second;");
  await page
    .getByRole("tab", { name: "second.sql" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close all" }).click();
  await expect(
    page.getByRole("heading", { name: "Save report.sql?" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Save second.sql?" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("tab", { name: "report.sql" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "second.sql" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT second;",
  );
  expect((await page.evaluate(() => (window as any).__fileMock)).saves).toEqual(
    ["SELECT first;"],
  );
});

test("Save As on a background tab captures its own SQL and preserves the active editor", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT from_file;");
  await page.getByRole("button", { name: "New SQL tab" }).click();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT active;");
  await page
    .getByRole("tab", { name: "report.sql" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Save SQL file as…" }).click();
  const state = await page.evaluate(() => (window as any).__fileMock);
  expect(state.saveAsTexts).toEqual(["SELECT from_file;"]);
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT active;",
  );
  await expect(page.getByRole("tab", { name: "copy.sql" })).toBeVisible();
  await page.reload();
  await page.getByRole("tab", { name: "copy.sql" }).click();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT from_file;",
  );
  await expect(page.locator(".tab-item.active .file-dirty")).toHaveCount(0);
});

test("Quit can keep a dirty file as a workspace draft without writing the file", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT changed;");
  await page.evaluate(() => (window as any).__fileMock.emitClose());
  await expect(
    page.getByRole("heading", { name: "Save SQL files before quitting?" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Keep Drafts" }).click();
  const state = await page.evaluate(() => (window as any).__fileMock);
  expect(state.saves).toEqual([]);
  expect(state.confirmed).toBe(1);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT changed;",
  );
  await expect(page.locator(".tab-item.active .file-dirty")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__fileMock.executed)).toBe(
    0,
  );
  await page.evaluate(
    () => ((window as any).__fileMock.saveResult = "conflict"),
  );
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .press(`${modifier}+s`);
  await expect(page.getByText(/changed on disk/i)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "SQL editor" })).toHaveText(
    "SELECT changed;",
  );
  expect(
    (await page.evaluate(() => (window as any).__fileMock)).saveBindings[0]
      .diskRevision,
  ).toBe(file.diskRevision);
});

test("Quit waits for a successful file save before closing", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT changed;");
  await page.evaluate(() => {
    (window as any).__fileMock.saveResult = "conflict";
    (window as any).__fileMock.holdSave = true;
    (window as any).__fileMock.emitClose();
  });
  await page.getByRole("button", { name: "Save to Files" }).click();
  await page.waitForFunction(() => !!(window as any).__fileMock.releaseSave);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Saving…" }),
  ).toBeDisabled();
  await page.evaluate(() => {
    (window as any).__fileMock.holdSave = false;
    (window as any).__fileMock.releaseSave();
  });
  await expect(
    page.getByRole("dialog").getByText(/changed on disk/i),
  ).toBeVisible();
  expect(await page.evaluate(() => (window as any).__fileMock.confirmed)).toBe(
    0,
  );
  await page.evaluate(() => ((window as any).__fileMock.saveResult = "saved"));
  await page.getByRole("button", { name: "Save to Files" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__fileMock.confirmed))
    .toBe(1);
});

test("Quit does not offer Keep Drafts after workspace persistence fails", async ({
  page,
}) => {
  await native(page);
  await page.getByRole("tab", { name: "Query 1" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open SQL file…" }).click();
  await refuseWorkspaceWrites(page);
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT unsaved;");
  await page.evaluate(() => (window as any).__fileMock.emitClose());
  await expect(
    page.getByRole("button", { name: "Keep Drafts" }),
  ).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__fileMock.confirmed)).toBe(
    0,
  );
});

test("Quit flushes a pending SQL draft before confirming close", async ({
  page,
}) => {
  await native(page);
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT newest draft;");
  await page.evaluate(() => (window as any).__fileMock.emitClose());
  await expect
    .poll(() => page.evaluate(() => (window as any).__fileMock.confirmed))
    .toBe(1);
  const saved = (await storedWorkspace(page))!;
  expect(saved.tabs[0].doc).toBe("SELECT newest draft;");
});

test("beforeunload warns after storage refuses a draft", async ({ page }) => {
  await native(page);
  await refuseWorkspaceWrites(page);
  await page
    .getByRole("textbox", { name: "SQL editor" })
    .fill("SELECT unsaved draft;");
  await expect(page.locator(".workbench-notice.error")).toContainText(
    "SQL text could not be saved",
  );
  const blocked = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(blocked).toBe(true);
  await expect(page.locator(".workbench-notice.error")).toContainText(
    "SQL text could not be saved",
  );
  await page
    .locator(".workbench-notice.error")
    .getByRole("button", { name: "Dismiss notification" })
    .click();
  await expect(page.locator(".workbench-notice.error")).toHaveCount(0);
});

test("native workbench menu events use the active workspace and respect modal focus", async ({
  page,
}) => {
  await native(page);
  await expect(page.getByRole("tab", { name: "Query 1" })).toBeVisible();
  await page.evaluate(() =>
    (window as any).__fileMock.emitWorkbenchAction("newTab"),
  );
  await expect(page.getByRole("tab", { name: "Query 2" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.evaluate(() =>
    (window as any).__fileMock.emitWorkbenchAction("settings"),
  );
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.evaluate(() =>
    (window as any).__fileMock.emitWorkbenchAction("newTab"),
  );
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("tablist", { name: "SQL tabs" }).getByRole("tab"),
  ).toHaveCount(2);
  await page.evaluate(() =>
    (window as any).__fileMock.emitWorkbenchAction("previousTab"),
  );
  await expect(page).toHaveTitle("Query 1 — No connection — SonicDB");
});

test("an informational toast expires independently of a concurrent save error", async ({
  page,
}) => {
  await native(page);
  await page.clock.install();
  await page.evaluate((file) => {
    (window as any).__fileMock.openResults.push({
      status: "opened",
      text: "SELECT 1;",
      file,
      normalizationNotice: true,
    });
    (window as any).__fileMock.emitFileAction("open");
  }, file);
  const notices = page.getByRole("complementary", { name: "Notifications" });
  await expect(notices.getByRole("status")).toContainText("Mixed line endings");
  await page.locator(".cm-content").fill("SELECT 2;");
  await page.evaluate(() => {
    (window as any).__fileMock.saveResult = "error";
    (window as any).__fileMock.emitFileAction("save");
  });
  await expect(notices.getByRole("alert")).toContainText(/could not be saved/i);
  await page.clock.fastForward(7100);
  await expect(notices.getByRole("status")).toHaveCount(0);
  await expect(notices.getByRole("alert")).toBeVisible();
});
