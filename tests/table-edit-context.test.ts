import { describe, expect, it } from "vitest";
import {
  resolveTableEditContext,
  sameEditSource,
  type TableEditContextInput,
} from "../src/queries/tableEditContext";
import { relationId } from "../src/metadata/tree";

function input(): TableEditContextInput {
  const nodeId = relationId("analytics", "public", "orders");
  return {
    profile: {
      id: "p1",
      engine: "postgresql",
      database: "analytics",
      targetKey: "route",
      readOnly: false,
    },
    source: { engine: "postgresql", nodeId },
    binding: { profileId: "p1", database: "analytics", targetKey: "route" },
    session: {
      profileId: "p1",
      database: "analytics",
      busy: false,
      checking: false,
      closing: false,
      connected: true,
      outcomeStatus: "completed",
      latestResultId: "r1",
      result: {
        resultId: "r1",
        tableNodeId: nodeId,
        status: "completed",
        sets: [{ rowVersions: true }],
      },
    },
    draft: { nodeId, resultId: "r1" },
  };
}

describe("table edit context", () => {
  it("accepts only the latest versioned result on its captured route", () => {
    expect(resolveTableEditContext(input())).toMatchObject({
      state: "editable",
      ownsResult: true,
      ownsDrafts: true,
    });
    for (const change of [
      (i: TableEditContextInput) => {
        i.profile!.targetKey = "other";
      },
      (i: TableEditContextInput) => {
        i.session.database = "other";
      },
      (i: TableEditContextInput) => {
        i.session.profileId = "p2";
      },
      (i: TableEditContextInput) => {
        i.session.latestResultId = "r2";
      },
      (i: TableEditContextInput) => {
        i.session.result!.tableNodeId = relationId(
          "analytics",
          "public",
          "other",
        );
      },
    ]) {
      const value = input();
      change(value);
      expect(resolveTableEditContext(value)).toMatchObject({
        state: "blocked",
        ownsResult: false,
        ownsDrafts: false,
      });
    }
  });

  it("suspends updates without losing draft ownership during read-only and session transitions", () => {
    for (const change of [
      (i: TableEditContextInput) => {
        i.profile!.readOnly = true;
      },
      (i: TableEditContextInput) => {
        i.session.busy = true;
      },
      (i: TableEditContextInput) => {
        i.session.checking = true;
      },
      (i: TableEditContextInput) => {
        i.session.closing = true;
      },
      (i: TableEditContextInput) => {
        i.session.connected = false;
      },
      (i: TableEditContextInput) => {
        i.session.result!.sets[0]!.rowVersions = false;
      },
    ]) {
      const value = input();
      change(value);
      expect(resolveTableEditContext(value)).toMatchObject({
        state: "blocked",
        ownsResult: true,
        ownsDrafts: true,
      });
    }
  });

  it("does not display drafts on another result or table", () => {
    const value = input();
    value.draft!.resultId = "old";
    expect(resolveTableEditContext(value)).toMatchObject({
      state: "editable",
      ownsResult: true,
      ownsDrafts: false,
    });
    value.draft!.nodeId = relationId("analytics", "public", "other");
    expect(resolveTableEditContext(value)).toMatchObject({
      state: "blocked",
      ownsResult: false,
      ownsDrafts: false,
    });
  });

  it("does not relocate a draft across server routes", () => {
    const value = input();
    const source = { ...value.source!, binding: value.binding! };
    expect(
      sameEditSource(source, { ...source, binding: { ...source.binding } }),
    ).toBe(true);
    expect(
      sameEditSource(source, {
        ...source,
        binding: { ...source.binding, targetKey: "other" },
      }),
    ).toBe(false);
    expect(
      sameEditSource(source, {
        ...source,
        nodeId: relationId("other", "public", "orders"),
      }),
    ).toBe(false);
  });
});
