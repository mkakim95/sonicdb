import { describe, expectTypeOf, it } from "vitest";
import type { SessionSnapshot as Sent } from "../src/ipc/generated/SessionSnapshot";
import type { SessionSnapshot } from "../src/queries/sessions";

// Checked by `npm run typecheck:tests`: what Rust sends must fit the type the
// frontend reads it as. The generated side is refreshed by `cargo test`.
describe("IPC contract", () => {
  it("SessionSnapshot as Rust sends it fits the frontend's type", () => {
    expectTypeOf<Sent>().toExtend<SessionSnapshot>();
  });
});
