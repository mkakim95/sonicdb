import { describe, expect, it } from "vitest";
import { colorValue, readColors } from "../src/connections/colors";

const storage = (value: string | null) => ({
  getItem: () => value,
  setItem: () => {},
});

describe("connection colours", () => {
  it("keeps only colours it knows, and survives what it cannot read", () => {
    expect(
      readColors(storage('{"prod":"red","dev":"green","odd":"#123456"}')),
    ).toEqual({ prod: "red", dev: "green" });
    expect(readColors(storage("not json"))).toEqual({});
    expect(readColors(storage(null))).toEqual({});
    expect(readColors(storage("[1]"))).toEqual({});
  });
  it("draws a named colour and nothing for none", () => {
    expect(colorValue("red")).toMatch(/^#[0-9a-f]{6}$/);
    expect(colorValue(undefined)).toBe("");
  });
});
