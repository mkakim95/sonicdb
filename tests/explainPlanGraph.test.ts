import { expect, it } from "vitest";
import {
  clickHousePlanGraph,
  redshiftPlanGraph,
} from "../src/queries/explainPlanGraph";

it("reads ClickHouse's pretty tree and keeps index details on the scan", () => {
  const plan = [
    "Output: id",
    "",
    "Union",
    "├──Filter (WHERE)",
    "│  │  Filter condition: id > 42",
    "│  └──ReadFromMergeTree (analytics.events)",
    "│        Indexes:",
    "│          PrimaryKey",
    "│            Granules: 1/8",
    "└──ReadFromStorage (analytics.archive)",
    "      Output: id",
  ].join("\n");

  expect(clickHousePlanGraph(plan)).toMatchObject([
    {
      label: "Union",
      children: [
        {
          label: "Filter (WHERE)",
          details: ["Filter condition: id > 42"],
          children: [
            {
              label: "ReadFromMergeTree (analytics.events)",
              details: ["Indexes:", "  PrimaryKey", "    Granules: 1/8"],
              children: [],
            },
          ],
        },
        { label: "ReadFromStorage (analytics.archive)", children: [] },
      ],
    },
  ]);
});

it("keeps Redshift redistribution tokens embedded in relation names", () => {
  const label = 'XN Seq Scan on "orders DS_BCAST_INNER archive"';
  expect(
    redshiftPlanGraph([
      "XN Hash Left Join DS_DIST_INNER (cost=1.00..2.00 rows=3 width=8)",
      `  -> ${label} (cost=0.00..1.00 rows=1 width=4)`,
    ]),
  ).toMatchObject([
    {
      label: "XN Hash Left Join",
      badge: "DS_DIST_INNER",
      children: [{ label, badge: undefined }],
    },
  ]);
});
