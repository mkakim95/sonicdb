import type { Page } from "@playwright/test";
import type { WorkspaceSnapshot } from "../../src/editor/workspace";

export function storedWorkspace(page: Page): Promise<WorkspaceSnapshot | null> {
  return page.evaluate(async () => {
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await read(indexedDB.open("sonicdb.sql-workspace"));
    try {
      const tx = db.transaction(["workspace", "tabs"], "readonly");
      const [layout, tabs] = await Promise.all([
        read(tx.objectStore("workspace").get("current")),
        read(tx.objectStore("tabs").getAll()),
      ]);
      if (!layout) return null;
      return {
        version: layout.version,
        nextId: layout.nextId,
        activeId: layout.activeId,
        tabs: layout.order.map((id: string) =>
          tabs.find((tab) => tab.id === id),
        ),
      };
    } finally {
      db.close();
    }
  });
}

export function refuseWorkspaceWrites(page: Page): Promise<void> {
  return page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode, options) {
      if (this.name === "sonicdb.sql-workspace" && mode === "readwrite")
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      return transaction.call(this, stores, mode, options);
    };
  });
}
