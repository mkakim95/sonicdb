import { readFileSync, writeFileSync } from "node:fs";
import { expect } from "vitest";
import type { TableStructure } from "../src/ipc/generated/TableStructure";

const url = (name: string) =>
  new URL(`./fixtures/designer/${name}`, import.meta.url);

export const designerFixture = (name: string) =>
  readFileSync(url(name), "utf8");

/** Expected catalog structure; see fixtures/designer/README.md for capture status. */
export const designerStructure = (name: string): TableStructure =>
  JSON.parse(designerFixture(name)) as TableStructure;

/**
 * Compare generated SQL with a committed script the Rust live tests execute.
 * SONICDB_UPDATE_DESIGNER_FIXTURES=1 rewrites it; review that diff by hand.
 */
export function expectGolden(name: string, actual: string) {
  if (process.env.SONICDB_UPDATE_DESIGNER_FIXTURES) {
    writeFileSync(url(name), actual);
    return;
  }
  expect(actual).toBe(designerFixture(name));
}
