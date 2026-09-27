import { describe, expect, it } from "vitest";
import { referencedRow, referencingRows } from "../src/queries/references";
import type { RelationInfo } from "../src/metadata/types";

const info: RelationInfo = {
  view: false,
  columns: [],
  rowKey: null,
  keys: [],
  indexes: [],
  foreignKeys: [
    {
      name: "orders_user_fk",
      columns: ["tenant", "user_id"],
      targetNamespace: "public",
      targetRelation: "users",
      targetColumns: ["tenant_id", "id"],
    },
  ],
  referencedBy: [
    {
      name: "payments_order_fk",
      sourceNamespace: "sales",
      sourceRelation: "payments",
      columns: ["order_tenant", "order_id"],
      targetColumns: ["tenant", "id"],
    },
    {
      name: "events_order_fk",
      sourceNamespace: "audit",
      sourceRelation: "events",
      columns: ["related_id"],
      targetColumns: ["id"],
    },
  ],
};

describe("foreign-key row filters", () => {
  it("pairs every local value with the target key and escapes quotes", () => {
    expect(
      referencedRow(info, "user_id", {
        tenant: "a'b",
        user_id: "9007199254740993",
      }),
    ).toEqual({
      namespace: "public",
      relation: "users",
      filter: `"tenant_id" = E'a''b' AND "id" = E'9007199254740993'`,
      label: "Go to public.users",
    });
  });
  it("does not navigate a NULL foreign key", () => {
    expect(
      referencedRow(info, "user_id", { tenant: "x", user_id: null }),
    ).toBeNull();
  });
  it("lists referencing relations in catalog order with their own column names", () => {
    expect(referencingRows(info, { tenant: "x", id: "42" })).toEqual([
      {
        namespace: "sales",
        relation: "payments",
        filter: `"order_tenant" = E'x' AND "order_id" = E'42'`,
        label: "sales.payments (order_tenant, order_id)",
      },
      {
        namespace: "audit",
        relation: "events",
        filter: `"related_id" = E'42'`,
        label: "audit.events (related_id)",
      },
    ]);
    expect(referencingRows(info, { tenant: null, id: "42" })).toHaveLength(1);
  });
});
