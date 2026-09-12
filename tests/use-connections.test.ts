import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/connections/api";
import { emptyDraft } from "../src/connections/form";
import { useConnections } from "../src/connections/useConnections";
import type {
  ConnectionProfile,
  ConnectionTestResult,
} from "../src/connections/types";

vi.mock("../src/connections/api", () => ({
  connectionsAvailable: vi.fn(() => true),
  listConnections: vi.fn(),
  saveConnection: vi.fn(),
  deleteConnection: vi.fn(),
  testConnection: vi.fn(),
}));

const profile: ConnectionProfile = {
  ...emptyDraft("postgresql"),
  id: "profile-1",
  name: "Warehouse",
  hasPassword: true,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.connectionsAvailable).mockReturnValue(true);
  vi.mocked(api.listConnections).mockResolvedValue([profile]);
});

describe("connection operations", () => {
  it("blocks all overlapping operations and releases the guard after an error", async () => {
    const connections = useConnections();
    let reject!: (reason: string) => void;
    vi.mocked(api.testConnection).mockReturnValue(
      new Promise<ConnectionTestResult>((_, fail) => {
        reject = fail;
      }),
    );
    const pending = connections.test(profile, { action: "keep" });
    const failure = expect(pending).rejects.toBe("Connection timed out");
    expect(connections.busy.value).toBe(true);
    await connections.test(profile, { action: "keep" });
    await connections.save(profile, { action: "keep" });
    await connections.remove(profile.id);
    expect(api.testConnection).toHaveBeenCalledTimes(1);
    expect(api.saveConnection).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
    reject("Connection timed out");
    await failure;
    expect(connections.busy.value).toBe(false);
    vi.mocked(api.testConnection).mockResolvedValue({
      elapsedMs: 1,
      message: "Success",
    });
    await connections.test(profile, { action: "keep" });
    expect(api.testConnection).toHaveBeenCalledTimes(2);
  });

  it("retains the initial order and sorts the updated list after save", async () => {
    const connections = useConnections();
    const other = { ...profile, id: "profile-2", name: "A second" };
    vi.mocked(api.listConnections).mockResolvedValue([profile, other]);
    await connections.load();
    expect(connections.profiles.value.map((p) => p.id)).toEqual([
      profile.id,
      other.id,
    ]);
    const saved = { ...profile, name: "Z renamed" };
    vi.mocked(api.saveConnection).mockResolvedValue({
      profile: saved,
      warning: "Old password cleanup failed",
    });
    await connections.save(saved, { action: "keep" });
    expect(connections.profiles.value).toEqual([other, saved]);
    expect(connections.notice.value).toBe("Old password cleanup failed");
    expect(connections.busy.value).toBe(false);
  });

  it("keeps profiles on failed writes and propagates errors to the appropriate UI", async () => {
    const connections = useConnections();
    await connections.load();
    vi.mocked(api.saveConnection).mockRejectedValue("Keychain unavailable");
    await expect(connections.save(profile, { action: "keep" })).rejects.toBe(
      "Keychain unavailable",
    );
    expect(connections.profiles.value).toEqual([profile]);
    expect(connections.busy.value).toBe(false);
    vi.mocked(api.deleteConnection).mockRejectedValue("Storage unavailable");
    await connections.remove(profile.id);
    expect(connections.listError.value).toBe("Storage unavailable");
    expect(connections.profiles.value).toEqual([profile]);
    expect(connections.busy.value).toBe(false);
    vi.mocked(api.deleteConnection).mockResolvedValue({
      warning: "Old password cleanup failed",
    });
    await connections.remove(profile.id);
    expect(connections.profiles.value).toEqual([]);
    expect(connections.notice.value).toBe("Old password cleanup failed");
  });

  it("does not invoke native operations in browser preview", async () => {
    vi.mocked(api.connectionsAvailable).mockReturnValue(false);
    const connections = useConnections();
    await connections.load();
    await connections.save(profile, { action: "forget" });
    await connections.test(profile, { action: "forget" });
    await connections.remove(profile.id);
    expect(api.listConnections).not.toHaveBeenCalled();
    expect(api.saveConnection).not.toHaveBeenCalled();
    expect(api.testConnection).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });
});
