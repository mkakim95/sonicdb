import { expect, test } from "vitest";
import { formatByteCount } from "../src/queries/analysis";

test("formats ClickHouse byte counts without losing UInt64 precision", () => {
  expect(formatByteCount("0")).toBe("0 B");
  expect(formatByteCount("67890")).toBe("66.3 KiB");
  expect(formatByteCount("987654")).toBe("964.5 KiB");
  expect(formatByteCount("18446744073709551615")).toBe("16.0 EiB");
});
