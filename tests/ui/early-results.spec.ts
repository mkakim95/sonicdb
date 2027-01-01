import { chooseConnection } from "./chooseConnection";
import type { SessionSnapshot } from "../../src/ipc/generated/SessionSnapshot";
import { installNativeMock } from "./nativeMock";
import { expect, test } from "@playwright/test";

test("shows growing rows before completion and retains the viewport after a late error", async ({
  page,
}) => {
  await installNativeMock(page, () => {
    const columns = [
      {
        name: "value",
        nativeType: "text",
        nativeTypeId: 25,
        typeModifier: -1,
        nullable: false,
        representation: "textOrBinary" as const,
      },
    ];
    const session: SessionSnapshot = {
      currentDatabase: null,
      searchPath: null,
      profileId: "p",
      engine: "postgresql" as const,
      activity: "idle",
      transaction: "none",
      affinity: "unknown",
      connected: true,
      queryId: null as string | null,
      transactionStartedAt: null,
      capabilities: ["sessionState", "cancellation"],
    };
    let count = 0;
    let queryId = "";
    let finish: ((status: "completed" | "failed") => void) | undefined;
    let terminal: "running" | "completed" | "failed" = "running";
    const descriptor = () => ({
      resultId: queryId,
      status: terminal,
      sets: [{ rowVersions: false, columns, rowCount: count }],
      rowsRetained: count,
      retainedBytes: count * 64,
      limitReason: null,
      tableNodeId: null,
    });
    Object.assign(window, {
      isTauri: true,
      __streamRows: (rows: number) => {
        count = rows;
      },
      __finishQuery: (status: "completed" | "failed") => finish?.(status),
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          list_connections: () => [
            {
              ...window.__nativeProfileDefaults,
              id: "p",
              name: "Local",
              engine: "postgresql" as const,
              host: "localhost",
              port: 5432,
              database: "test",
              username: "me",
              tlsMode: "disable" as const,
              connectTimeoutSeconds: 10,
              queryTimeoutSeconds: 30,
              hasPassword: false,
            },
          ],
          query_safety: () => [],
          execute_query: (args) => {
            queryId = args.queryId;
            count = 0;
            terminal = "running";
            session.queryId = queryId;
            session.activity = "running";
            return new Promise((resolve) => {
              finish = (status) => {
                terminal = status;
                session.activity = "idle";
                session.queryId = null;
                resolve({
                  analysisAvailable: false,
                  queryId,
                  status,
                  elapsedMs: 400,
                  rowsSeen: String(count),
                  message:
                    status === "failed" ? "Read failed." : "Query complete.",
                  session: { ...session },
                  result: descriptor(),
                  messages: [],
                  messagesTruncated: false,
                });
              };
            });
          },
          session_snapshot: () => ({ ...session }),
          result_progress: () => ({
            resultId: queryId,
            status: terminal,
            rowCounts: [count],
            rowsRetained: count,
            retainedBytes: count * 64,
            limitReason: null,
          }),
          result_descriptor: () => descriptor(),
          result_viewport: (args) => ({
            rowStart: args.rowStart,
            columnStart: args.columnStart,
            rows: Array.from(
              {
                length: Math.min(
                  args.rowCount,
                  Math.max(0, count - args.rowStart),
                ),
              },
              (_, index) => [
                {
                  text: `row ${args.rowStart + index + 1}`,
                  isNull: false,
                  truncated: false,
                  encoding: "utf8" as const,
                },
              ],
            ),
          }),
        }),
      },
    });
  });
  await page.goto("/");
  await chooseConnection(page, "p");
  await page.locator(".cm-content").fill("select value from slow_table");
  await page.getByRole("button", { name: "Run query" }).click();
  await expect(page.locator(".output-status")).toContainText("Running");
  await expect(page.getByText("Waiting for rows…")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Find", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", {
      name: "Export",
      exact: true,
    }),
  ).toBeDisabled();
  await page.evaluate(() => (window as any).__streamRows(20));
  await expect(page.locator(".grid-scroll")).toHaveAttribute(
    "aria-rowcount",
    "21",
  );
  await page.getByRole("gridcell", { name: "Row 1, value" }).click();
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  await page.evaluate(() => (window as any).__streamRows(80));
  await expect(page.locator(".grid-scroll")).toHaveAttribute(
    "aria-rowcount",
    "81",
  );
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  await expect(page.getByText("row 1", { exact: true })).toBeVisible();
  const scroller = page.locator(".grid-scroll");
  await scroller.evaluate((element) => (element.scrollTop = 400));
  await page.getByRole("gridcell").first().click();
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  const before = await scroller.evaluate((element) => element.scrollTop);
  expect(before).toBeGreaterThan(0);
  await page.evaluate(() => (window as any).__finishQuery("failed"));
  await expect(page.locator(".output-status")).toContainText("Failed");
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);
  await expect(page.locator('.grid-cell[aria-selected="true"]')).toHaveCount(1);
  await expect(page.getByText("Read failed.")).toBeVisible();
});
