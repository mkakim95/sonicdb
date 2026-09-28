# IPC Contract Check

Status: incremental coverage, 2026-09-28. The checked responses are
`SessionSnapshot`, `QueryOutcome`, `ConnectionProfile`, `ResultDescriptor`,
`Viewport`, and `EditRow`, including their nested types.

`ConnectionProfile` is checked against `ConnectionProfilePayload`, the wire
shape before validation. Rust flattens `ConnectionDraft`, whose identifier can
be null. The frontend's connection API rejects a missing or empty saved-profile
identifier before returning the stricter `ConnectionProfile` to its callers.

## 1. How it works

Each covered Rust type derives [`ts-rs`](https://crates.io/crates/ts-rs)
(12.0.1, a dev-dependency) behind `cfg_attr(test, …)`, so the release build is
unchanged. `cargo test` writes the TypeScript for those types to
`src/ipc/generated/`. `.cargo/config.toml` at the repository root sets
`TS_RS_EXPORT_DIR`, so the output lands in the same place whether cargo runs
from the root with `--manifest-path` or from `src-tauri/`.
`tests/ipc-contract.test.ts` asserts, at compile time, that each generated
type extends the frontend's hand-written type. `npm run typecheck:tests`,
which is part of `npm run check`, fails when it does not. CI then runs
`cargo test` and fails if `src/ipc/generated/` differs from what is committed.

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings  # regenerate
npm run typecheck:tests                                                   # check the contract
```

## 2. How to add a type

1. On the Rust type, and on every type it contains that is not yet covered, add:
   ```rust
   #[cfg_attr(test, derive(ts_rs::TS), ts(export))]
   ```
   `ts-rs` honours the existing `serde` attributes (`rename_all`,
   `rename`, `flatten`, `skip_serializing_if`).
2. For `u64` or `i64` fields that serde sends as JSON numbers, override the
   emitted `bigint`: `#[cfg_attr(test, ts(type = "number"))]` (or
   `"number | null"` for `Option`). Add a comment saying why the value is
   below 2^53. Fields that are sent as strings for exactness, such as row
   counts shown as `"0"`, need `ts(type = "string")`, which must match what
   serde really does.
3. Run the export command above and commit the new files in `src/ipc/generated/`.
4. Add one line to `tests/ipc-contract.test.ts`:
   `expectTypeOf<Sent>().toExtend<FrontendType>();`

## 3. What this does not catch

- **One direction only.** The Rust type must extend the TS type, so TS may
  declare fields or enum variants that Rust never sends. That is harmless to
  reading, but it is not full equality.
- **Arguments.** `invoke("command", { … })` argument objects are still
  unchecked against the Rust parameter names.
- **Playwright mocks.** The IPC mocks in `tests/ui/*.spec.ts` are untyped
  (`args: any`) and can drift freely.
- **Types not yet covered**, listed below.

## 4. Rollout estimate

The initial 53-command inventory in `src-tauri/src/lib.rs` returned 8 unit results, a handful of
primitives (`String`, `bool`, `usize`, `Vec<String>`) and about **28
structured response types**:

`QueryOutcome`, `ResultDescriptor`, `ResultProgress`, `Viewport`, `ExactCell`,
`CopyCell`, `FoundCell`, `RowVersion`, `ExportOutcome`, `FullExportOutcome`,
`ProgressSnapshot`, `CsvPreview`, `CsvImportResult`, `ConnectionProfile`,
`SaveConnectionResult`, `DeleteConnectionResult`, `ConnectionTestResult`,
`MetadataChildren`, `MetadataSearchResult`, `RelationInfo`, `ActiveQuery`,
`HistoryPage`, `Warning`, `ClickHouseAnalysis`, `OpenOutcome`, `SaveOutcome`,
`DiagnosticSnapshot`, and one untyped `serde_json::Value` (PostgreSQL
analysis).

Several of them pull in nested types, for example `QueryOutcome` →
`ResultDescriptor` → column descriptors and messages, or `ConnectionProfile`
→ flattened `ConnectionDraft` → SSH settings and TLS mode. A fair guess is
**about 50 derives in total**. Each type costs a few minutes when it matches.
Most of the time goes into resolving real mismatches, especially `u64`
fields and the exact-value strings. **Estimate: 2–3 days** for full response
coverage, done type by type so that each mismatch is reviewed rather than
papered over.

The first expansion covers query outcomes, saved connection profiles, result
descriptors, and viewports. The new bulk-edit response `EditRow` also exports
and checks `CopyCell` and `RowVersion`. Remaining candidates include
`ResultProgress`, `ExactCell`, and the connection save/test result wrappers.

## 5. Findings

- `u64` maps to `bigint` in ts-rs, while serde sends a JSON number.
  `SessionSnapshot.transaction_started_at` (Unix milliseconds) is overridden
  to `number | null`. Every remaining `u64` field needs the same decision.
- Apart from that, the first check found **no mismatch** between the Rust
  `SessionSnapshot` and `src/queries/sessions.ts`. The TS type is looser
  (`searchPath?` and `currentDatabase?` are optional there, but always
  present from Rust), which the one-directional check accepts.
- The expanded checks exposed broad wire strings for result status, message
  kind, and cell encoding. Serialized Rust enums now constrain these fields to
  the frontend's accepted values. Unknown stored result statuses are rejected
  by descriptor and progress reads.
- Query elapsed milliseconds and validated connection/query timeouts are JSON
  numbers. Their generated declarations explicitly use `number`; timeout
  validation caps them at 3,600 seconds.
- `.cargo/config.toml` is only discovered from the working directory upwards.
  A copy under `src-tauri/.cargo/` is ignored when cargo runs from the
  repository root, and ts-rs then falls back to `src-tauri/bindings/`. The
  config therefore lives at the root.
- Both negative checks fail as they should:
  - renaming the wire field with `#[serde(rename = "profileRef")]` fails with
    `profileId: "Expected: string, Actual: never"`;
  - adding an `Activity::Paused` variant fails because the generated union is
    wider than the TS one.
