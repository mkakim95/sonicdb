import { chooseConnection } from "./chooseConnection";
import type { ResultDescriptor } from "../../src/ipc/generated/ResultDescriptor";
import type { SessionSnapshot } from "../../src/ipc/generated/SessionSnapshot";
import { installNativeMock } from "./nativeMock";
import { expect, test, type Page } from "@playwright/test";

async function fixture(page: Page) {
  await installNativeMock(page, () => {
    const metrics = {
      executions: 0,
      active: 0,
      closes: 0,
    };
    const profile = {
      ...window.__nativeProfileDefaults,
      id: "acceptance",
      name: "Acceptance fixture",
      engine: "postgresql" as const,
      host: "localhost",
      port: 5432,
      database: "test",
      username: "test",
      tlsMode: "disable" as const,
      connectTimeoutSeconds: 10,
      queryTimeoutSeconds: 30,
      hasPassword: false,
    };
    const session: SessionSnapshot = {
      currentDatabase: null,
      searchPath: null,
      profileId: profile.id,
      engine: "postgresql" as const,
      activity: "idle",
      transaction: "none",
      affinity: "unknown",
      connected: true,
      queryId: null,
      transactionStartedAt: null,
      capabilities: ["manualTransactions"],
    };
    let descriptor: ResultDescriptor | null = null;
    let hold = false;
    let release: (() => void) | null = null;
    Object.assign(window, {
      isTauri: true,
      __acceptance: {
        metrics,
        holdNext: () => {
          hold = true;
        },
        release: () => {
          release?.();
          release = null;
        },
        held: () => release !== null,
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" } },
        transformCallback: () => 1,
        invoke: window.__createNativeInvoke({
          query_safety: () => [],
          list_connections: () => [profile],
          execute_query: (args) => {
            metrics.executions++;
            const rows = 1_000_000;
            descriptor = {
              tableNodeId: null,
              resultId: args.queryId,
              status: "completed" as const,
              rowsRetained: rows,
              retainedBytes: rows * 8000,
              limitReason: null,
              sets: [
                {
                  rowVersions: false,
                  rowCount: rows,
                  columns: Array.from({ length: 1000 }, (_, i) => ({
                    name: `column_${i}`,
                    nativeType: "String",
                    nativeTypeId: null,
                    typeModifier: null,
                    nullable: true,
                    representation: "textOrBinary" as const,
                  })),
                },
              ],
            };
            return {
              analysisAvailable: false,
              queryId: args.queryId,
              status: "completed" as const,
              elapsedMs: 1,
              rowsSeen: String(rows),
              message: "Query completed.",
              session,
              result: descriptor,
              messages: [],
              messagesTruncated: false,
            };
          },
          result_descriptor: ({ resultId }) => {
            if (descriptor?.resultId !== resultId)
              throw new Error("Unknown result");
            return descriptor;
          },
          result_viewport: async (args) => {
            if (args.resultId !== descriptor?.resultId)
              throw new Error("Unknown result");
            if (
              args.rowCount > 200 ||
              args.columnCount > 64 ||
              args.rowCount * args.columnCount > 2048
            )
              throw new Error("Unbounded viewport request");
            if (
              args.rowStart < 0 ||
              args.columnStart < 0 ||
              args.rowStart + args.rowCount > descriptor.rowsRetained ||
              args.columnStart + args.columnCount > 1000
            )
              throw new Error("Viewport outside result bounds");
            const execution = metrics.executions;
            metrics.active++;
            try {
              if (hold) {
                hold = false;
                await new Promise<void>((done) => {
                  release = done;
                });
              }
              return {
                rowStart: args.rowStart,
                columnStart: args.columnStart,
                rows: Array.from({ length: args.rowCount }, (_, row) =>
                  Array.from({ length: args.columnCount }, (_, column) => ({
                    text: `q${execution}:r${args.rowStart + row}c${args.columnStart + column}`,
                    isNull: false,
                    truncated: false,
                    encoding: "utf8" as const,
                  })),
                ),
              };
            } finally {
              metrics.active--;
            }
          },
          session_snapshot: () => session,
          close_session: () => {
            metrics.closes++;
            descriptor = null;
          },
          set_result_active: () => {},
        }),
      },
    });
  });
  await page.goto("/");
  await chooseConnection(page, "acceptance");
}

async function run(page: Page, sql: string) {
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: "Run query" }).click();
}

async function rendered(page: Page, prefix: string) {
  const grid = page.getByRole("grid", { name: "Query results" });
  await expect(grid.getByRole("gridcell").first()).toHaveText(
    new RegExp(`^${prefix}`),
  );
  await expect(grid.locator(".cell-loading")).toHaveCount(0);
  return grid;
}

test("rerun and close discard pending viewport responses without restoring old result cells", async ({
  page,
}) => {
  await fixture(page);
  await run(page, "select million");
  const grid = await rendered(page, "q1:");
  await page.evaluate(() => (window as any).__acceptance.holdNext());
  await grid.evaluate((element) => {
    element.scrollTop = 25_000_000;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect
    .poll(() => page.evaluate(() => (window as any).__acceptance.held()))
    .toBe(true);
  await run(page, "select million again");
  await rendered(page, "q2:");
  await page.evaluate(() => (window as any).__acceptance.release());
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__acceptance.metrics.active),
    )
    .toBe(0);
  await expect(grid.getByRole("gridcell").first()).toHaveText("q2:r0c0");
  await expect(grid.getByText(/^q1:/)).toHaveCount(0);

  await page.evaluate(() => (window as any).__acceptance.holdNext());
  await grid.evaluate((element) => {
    element.scrollTop = 20_000_000;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect
    .poll(() => page.evaluate(() => (window as any).__acceptance.held()))
    .toBe(true);
  await page
    .getByRole("button", { name: "Close Acceptance fixture — console" })
    .click();
  await expect(grid).toHaveCount(0);
  await page.evaluate(() => (window as any).__acceptance.release());
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).__acceptance.metrics.active),
    )
    .toBe(0);
  await expect(grid).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).__acceptance.metrics.closes),
  ).toBe(1);
});
