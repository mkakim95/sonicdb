import { expect, test } from "vitest";
import {
  agoText,
  deadShare,
  statementTime,
  terminable,
} from "../src/queries/postgresDiagnostics";

test("only visible client sessions on writable profiles can be terminated", () => {
  const session = {
    pid: "741",
    user: "writer",
    backendStartedAt: "2026-12-01 14:00:00+00",
  };
  expect(terminable(session, false)).toBe(true);
  expect(terminable(session, true)).toBe(false);
  expect(terminable({ ...session, backendStartedAt: null }, false)).toBe(false);
  expect(terminable({ ...session, user: "" }, false)).toBe(false);
  // PostgreSQL reports a prepared transaction as process 0.
  expect(terminable({ ...session, pid: "0" }, false)).toBe(false);
});

test("the dead share is a whole percentage that never hides dead rows", () => {
  expect(deadShare("41000000", "9200000")).toBe("18%");
  expect(deadShare("0", "0")).toBe("0%");
  expect(deadShare("1000000", "1")).toBe("<1%");
  expect(deadShare("0", "5")).toBe("100%");
  expect(deadShare("1", "9007199254740993")).toBe("99%");
});

test("maintenance ages use the largest whole unit", () => {
  expect(agoText(null)).toBe("Not recorded");
  expect(agoText(30_000)).toBe("Less than a minute ago");
  expect(agoText(60_000)).toBe("1 minute ago");
  expect(agoText(3_599_999)).toBe("59 minutes ago");
  expect(agoText(3_600_000)).toBe("1 hour ago");
  expect(agoText(518_400_000)).toBe("6 days ago");
});

test("statement times keep useful precision from microseconds to days", () => {
  expect(statementTime(0)).toBe("0.00 ms");
  expect(statementTime(0.042)).toBe("0.04 ms");
  expect(statementTime(12.34)).toBe("12.3 ms");
  expect(statementTime(999.96)).toBe("1.0 s");
  expect(statementTime(1_500)).toBe("1.5 s");
  expect(statementTime(59_960)).toBe("1m 0s");
  expect(statementTime(90_000)).toBe("1m 30s");
  expect(statementTime(18_720_000)).toBe("5h 12m");
  expect(statementTime(1_051_200_000)).toBe("12d 4h");
});
