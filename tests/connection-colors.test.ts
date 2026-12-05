import { describe, expect, it } from "vitest";
import { colorValue, readColors } from "../src/connections/colors";

const storage = (value: string | null) => ({
  getItem: () => value,
  setItem: () => {},
});

describe("connection colors", () => {
  it("keeps only colors it knows, and survives what it cannot read", () => {
    expect(
      readColors(storage('{"prod":"red","dev":"green","odd":"#123456"}')),
    ).toEqual({ prod: "red", dev: "green" });
    expect(readColors(storage("not json"))).toEqual({});
    expect(readColors(storage(null))).toEqual({});
    expect(readColors(storage("[1]"))).toEqual({});
  });
  it("draws a named color and nothing for none", () => {
    expect(colorValue("red")).toBe("var(--connection-red)");
    expect(colorValue(undefined)).toBe("");
  });
});
