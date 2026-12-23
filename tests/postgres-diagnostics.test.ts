import { expect, test } from "vitest";
import { terminable } from "../src/queries/postgresDiagnostics";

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
