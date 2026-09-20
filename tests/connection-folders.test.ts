import { describe, expect, it } from "vitest";
import {
  connectionPayload,
  draftFromProfile,
  emptyDraft,
  explorerTargetChanged,
} from "../src/connections/form";
import {
  folderNames,
  folderOf,
  groupProfiles,
  visibleProfiles,
} from "../src/connections/folders";
import type { ConnectionProfile } from "../src/connections/types";

function profile(
  name: string,
  folder = "",
  extra: Partial<ConnectionProfile> = {},
): ConnectionProfile {
  return {
    ...emptyDraft("postgresql"),
    id: `id-${name}-${folder}`,
    name,
    host: "db.example.test",
    database: "postgres",
    username: "analyst",
    folder,
    hasPassword: false,
    ...extra,
  };
}

describe("sidebar folders", () => {
  it("interleaves folders and unfiled connections in one name order", () => {
    // The order DataGrip's Database Explorer draws: `@172.17.10.31` sits
    // above `localhost` and `mock-server` because `@` sorts above a letter,
    // not because loose connections come first.
    const entries = groupProfiles([
      profile("mock-server pg", "mock-server"),
      profile("@172.17.10.31"),
      profile("local pg", "localhost"),
      profile("mock-server ch", "mock-server"),
    ]);
    expect(
      entries.map((entry) =>
        entry.kind === "folder" ? `[${entry.name}]` : entry.profile.name,
      ),
    ).toEqual(["@172.17.10.31", "[localhost]", "[mock-server]"]);
    const held = entries.find(
      (entry) => entry.kind === "folder" && entry.name === "mock-server",
    );
    expect(
      held?.kind === "folder" && held.profiles.map(({ name }) => name),
    ).toEqual(["mock-server ch", "mock-server pg"]);
  });

  it("a folder exists exactly as long as a connection names it", () => {
    // Nothing stores a folder of its own, so there is no empty one to find
    // and none to clean up when the last connection leaves.
    expect(groupProfiles([profile("only", "gone")])).toHaveLength(1);
    expect(groupProfiles([profile("only")])).toEqual([
      { kind: "connection", profile: profile("only") },
    ]);
    expect(
      folderNames([profile("a", "two"), profile("b", "one"), profile("c")]),
    ).toEqual(["one", "two"]);
    // A folder is matched on its trimmed name, so one typed with a stray
    // space is the folder it reads as rather than a second one beside it.
    expect(folderOf(profile("a", "  mock-server  "))).toBe("mock-server");
    expect(
      groupProfiles([profile("a", " dev"), profile("b", "dev ")]),
    ).toHaveLength(1);
  });

  it("a closed folder hides the connections it holds, and only those", () => {
    // `a-loose` sorts above the folder and `z-loose` below it, so the two
    // also pin down that a folder's connections come out in its own place
    // rather than before or after every loose one.
    const entries = groupProfiles([
      profile("z-loose"),
      profile("filed", "mock-server"),
      profile("a-loose"),
    ]);
    expect(visibleProfiles(entries, new Set()).map(({ name }) => name)).toEqual(
      ["a-loose", "filed", "z-loose"],
    );
    expect(
      visibleProfiles(entries, new Set(["mock-server"])).map(
        ({ name }) => name,
      ),
    ).toEqual(["a-loose", "z-loose"]);
  });

  it("filing a connection does not move the target its tree and password belong to", () => {
    // A folder names a row in the sidebar and nothing on the server, so the
    // explorer must not throw the cached tree away when one changes — the
    // backend's own `same_target` draws the line in the same place.
    const saved = profile("Warehouse", "localhost");
    const moved = { ...draftFromProfile(saved), folder: "mock-server" };
    expect(explorerTargetChanged(moved, saved)).toBe(false);
    expect(explorerTargetChanged({ ...moved, database: "other" }, saved)).toBe(
      true,
    );
  });

  it("sends a trimmed folder, and an unfiled connection sends none", () => {
    const typed = { ...emptyDraft("postgresql"), folder: "  mock-server  " };
    expect(connectionPayload(typed, "keep", "").draft.folder).toBe(
      "mock-server",
    );
    expect(
      connectionPayload(emptyDraft("postgresql"), "keep", "").draft.folder,
    ).toBe("");
    // A profile stored before folders existed decodes as unfiled rather than
    // as `undefined`, which the backend would refuse.
    const older = profile("Old");
    delete (older as Partial<ConnectionProfile>).folder;
    expect(draftFromProfile(older).folder).toBe("");
  });
});
