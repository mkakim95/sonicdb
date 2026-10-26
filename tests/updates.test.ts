import { describe, expect, it, vi } from "vitest";
import { createUpdates, type UpdateHandle } from "../src/updates/updates";

function update(): UpdateHandle {
  return {
    version: "0.1.1",
    body: "Improved SQL completion.",
    download: vi.fn().mockResolvedValue(undefined),
    install: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe("application updates", () => {
  it("checks once at a time and retains an available update after a failed recheck", async () => {
    const release = update();
    let resolve!: (value: UpdateHandle) => void;
    const check = vi.fn(
      () => new Promise<UpdateHandle>((done) => (resolve = done)),
    );
    const updates = createUpdates({ enabled: true, check });
    const first = updates.check();
    await updates.check();
    expect(check).toHaveBeenCalledTimes(1);
    resolve(release);
    await first;
    expect(updates.phase.value).toBe("available");
    check.mockRejectedValueOnce(new Error("offline"));
    await updates.check();
    expect(updates.release.value?.version).toBe("0.1.1");
    expect(updates.error.value).toContain("offline");
  });

  it("downloads with progress, installs once, and releases native resources", async () => {
    const release = update();
    let finish!: () => void;
    release.download = vi.fn(async (progress) => {
      progress({ event: "Started", data: { contentLength: 100 } });
      progress({ event: "Progress", data: { chunkLength: 30 } });
      await new Promise<void>((done) => (finish = done));
    });
    const updates = createUpdates({
      enabled: true,
      check: async () => release,
    });
    await updates.check();
    const installing = updates.install();
    expect(updates.percent.value).toBe(30);
    expect(updates.phase.value).toBe("downloading");
    await updates.install();
    finish();
    await installing;
    expect(release.download).toHaveBeenCalledTimes(1);
    expect(release.install).toHaveBeenCalledTimes(1);
    expect(release.close).toHaveBeenCalledTimes(1);
    expect(updates.phase.value).toBe("installed");
    await updates.check();
    expect(updates.phase.value).toBe("installed");
  });

  it("never installs when download or signature verification fails and allows retry", async () => {
    const release = update();
    vi.mocked(release.download).mockRejectedValueOnce(
      new Error("invalid signature"),
    );
    const updates = createUpdates({
      enabled: true,
      check: async () => release,
    });
    await updates.check();
    await updates.install();
    expect(release.install).not.toHaveBeenCalled();
    expect(updates.phase.value).toBe("available");
    expect(updates.error.value).toContain("invalid signature");
    await updates.install();
    expect(updates.phase.value).toBe("installed");
  });

  it("closes replaced resources and late checks after disposal", async () => {
    const first = update();
    let resolve!: (value: UpdateHandle) => void;
    const check = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(
        () => new Promise<UpdateHandle>((done) => (resolve = done)),
      );
    const updates = createUpdates({ enabled: true, check });
    await updates.check();
    const pending = updates.check();
    await updates.dispose();
    const late = update();
    resolve(late);
    await pending;
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(updates.release.value).toBeNull();
  });

  it("does not contact the updater outside the desktop app", async () => {
    const check = vi.fn();
    const updates = createUpdates({ enabled: false, check });
    await updates.check();
    await updates.install();
    expect(check).not.toHaveBeenCalled();
    expect(updates.phase.value).toBe("unavailable");
  });
});
