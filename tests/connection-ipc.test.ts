import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  listConnections,
  saveConnection,
  duplicateConnection,
} from "../src/connections/api";
import { emptyDraft } from "../src/connections/form";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));
beforeEach(() => vi.mocked(invoke).mockReset());

const profile = {
  ...emptyDraft("postgresql"),
  id: "saved-profile",
  targetKey: "route",
  hasPassword: false,
  hasSshPassphrase: false,
};

describe("connection IPC boundary", () => {
  it("accepts saved profiles and preserves their route and flags", async () => {
    vi.mocked(invoke).mockResolvedValue([profile]);
    expect(await listConnections()).toEqual([profile]);
  });
  it("refuses a nullable draft identifier in a saved-profile response", async () => {
    vi.mocked(invoke).mockResolvedValue([{ ...profile, id: null }]);
    await expect(listConnections()).rejects.toThrow(
      "The saved connection has no identifier.",
    );
  });
  it("validates identifiers in save and duplicate responses", async () => {
    vi.mocked(invoke).mockResolvedValue({
      profile: { ...profile, id: "" },
      warning: null,
    });
    await expect(
      saveConnection(emptyDraft("postgresql"), { action: "forget" }),
    ).rejects.toThrow("The saved connection has no identifier.");
    await expect(duplicateConnection("saved-profile")).rejects.toThrow(
      "The saved connection has no identifier.",
    );
  });
});
