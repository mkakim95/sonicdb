import { describe, expectTypeOf, it } from "vitest";
import type { SessionSnapshot as Sent } from "../src/ipc/generated/SessionSnapshot";
import type { SessionSnapshot } from "../src/queries/sessions";
import type { QueryOutcome as SentQueryOutcome } from "../src/ipc/generated/QueryOutcome";
import type { ConnectionProfile as SentProfile } from "../src/ipc/generated/ConnectionProfile";
import type { ResultDescriptor as SentResult } from "../src/ipc/generated/ResultDescriptor";
import type { Viewport as SentViewport } from "../src/ipc/generated/Viewport";
import type { EditRow as SentEditRow } from "../src/ipc/generated/EditRow";
import type { QueryOutcome } from "../src/queries/sessions";
import type { ConnectionProfilePayload } from "../src/connections/types";
import type {
  EditRow,
  ResultDescriptor,
  ResultViewport,
} from "../src/queries/results";

// Checked by `npm run typecheck:tests`: what Rust sends must fit the type the
// frontend reads it as. The generated side is refreshed by `cargo test`.
describe("IPC contract", () => {
  it("SessionSnapshot as Rust sends it fits the frontend's type", () => {
    expectTypeOf<Sent>().toExtend<SessionSnapshot>();
  });
  it("query outcomes and result windows fit their frontend types", () => {
    expectTypeOf<SentQueryOutcome>().toExtend<QueryOutcome>();
    expectTypeOf<SentResult>().toExtend<ResultDescriptor>();
    expectTypeOf<SentViewport>().toExtend<ResultViewport>();
    expectTypeOf<SentEditRow>().toExtend<EditRow>();
  });
  it("connection profile payloads fit the type validated at the desktop boundary", () => {
    expectTypeOf<SentProfile>().toExtend<ConnectionProfilePayload>();
  });
});
