import { afterEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "../src/platform/clipboard";

// Only the browser clipboard boundary is replaced; promises and blobs are real.
class PendingClipboardItem {
  constructor(private data: Record<string, Promise<Blob>>) {}
  async getType(type: string): Promise<Blob> {
    return this.data[type]!;
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("clipboard text", () => {
  it("starts the clipboard write before async text resolves", async () => {
    let resolve!: (value: string) => void;
    const text = new Promise<string>((done) => (resolve = done));
    let started = false;
    let copied: string | undefined;
    vi.stubGlobal("ClipboardItem", PendingClipboardItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        async write(items: ClipboardItem[]) {
          started = true;
          const blob = await items[0]!.getType("text/plain");
          expect(blob.type).toBe("text/plain");
          copied = await blob.text();
        },
      },
    });

    const pending = writeClipboardText(text);
    const startedSynchronously = started;
    const copiedBeforeRead = copied;
    resolve("Exact text\nwith a second line");
    await pending;
    expect(startedSynchronously).toBe(true);
    expect(copiedBeforeRead).toBeUndefined();
    expect(copied).toBe("Exact text\nwith a second line");
  });

  it("uses writeText after reading text when ClipboardItem is unavailable", async () => {
    let resolve!: (value: string) => void;
    const text = new Promise<string>((done) => (resolve = done));
    const copied: string[] = [];
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", {
      clipboard: {
        async writeText(value: string) {
          copied.push(value);
        },
      },
    });

    const pending = writeClipboardText(text);
    expect(copied).toEqual([]);
    resolve("Fallback text");
    await pending;
    expect(copied).toEqual(["Fallback text"]);
  });

  it("preserves a clipboard write rejection for the caller", async () => {
    const failure = new DOMException("Write denied", "NotAllowedError");
    vi.stubGlobal("ClipboardItem", PendingClipboardItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        async write() {
          throw failure;
        },
      },
    });

    await expect(writeClipboardText(Promise.resolve("Text"))).rejects.toBe(
      failure,
    );
  });

  it("does not replace the clipboard error when WebKit masks a read failure", async () => {
    const failure = new DOMException("Clipboard aborted", "AbortError");
    vi.stubGlobal("ClipboardItem", PendingClipboardItem);
    vi.stubGlobal("navigator", {
      clipboard: {
        async write(items: ClipboardItem[]) {
          try {
            await items[0]!.getType("text/plain");
          } catch {
            throw failure;
          }
        },
      },
    });

    await expect(
      writeClipboardText(Promise.reject("The result exceeded the copy limit.")),
    ).rejects.toBe(failure);
  });

  it("does not write when the fallback text read fails", async () => {
    const copied: string[] = [];
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("navigator", {
      clipboard: {
        async writeText(value: string) {
          copied.push(value);
        },
      },
    });

    await expect(
      writeClipboardText(Promise.reject("The result is no longer available.")),
    ).rejects.toBe("The result is no longer available.");
    expect(copied).toEqual([]);
  });
});
