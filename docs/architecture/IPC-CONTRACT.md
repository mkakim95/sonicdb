# IPC Contract Check

Status: command coverage and generated structured response coverage, 2026-10-25.
All commands registered in `src-tauri/src/lib.rs` have generated argument
and result contracts. Application IPC calls in connections, metadata, queries,
SQL files, saved queries and desktop lifecycle use `invokeCommand`.

## Generation and checks

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked export_bindings
node scripts/generate-ipc.mjs
npm run typecheck:tests
```

The first command uses the existing test-only `ts-rs` dependency to export
Rust payload declarations into `src/ipc/generated/`. The command generator
then reads the registered handler and its actual Rust signatures. It excludes
injected `AppHandle` and `State`, converts wire argument names to camelCase,
unwraps successful `Result` values, and emits `generated/commands.ts`.
Unsupported attributes, parameter/type syntax, unresolved registered paths,
missing payload derives/exports and duplicate command names fail generation.
The parser supports the current module layout and the `pub use commands::*`
re-export; a different re-export shape must be added explicitly.
The generator also removes trailing whitespace from payload declarations so
Git whitespace checks and repeatable generation agree without manual edits.

`npm run check:all` generates both layers before checking TypeScript and
rejects changes or new files in the committed generated directory. Generated
files must be reviewed and committed with the corresponding Rust change.
They are not edited or formatted manually.

## Typed application boundary

`src/ipc/commands.ts` exports `Command`, `CommandArgs`, `CommandResult` and
`invokeCommand`. The command determines the response type; a caller cannot
supply an arbitrary result generic. Command-specific arguments reject missing
required fields, wrong names, wrong value types and excess literal fields.
Top-level Rust `Option<T>` arguments allow omission and explicit null.
The nested optional export target and namespace retain the same semantics.
This is compile-time checking; Rust still owns runtime validation and bounds.

Payload fields preserve serde names, flattened fields and skipped fields.
Serde JSON numeric fields remain TypeScript numbers, including cursors,
indexes, times and export/import counters. Exact row counts and row keys that
Rust sends as strings remain strings. The change introduces no numeric
coercion and no new guarantee for values beyond JavaScript's exact-number
range. Existing frontend connection drafts provide their complete defaulted
fields; the generated output-shaped draft declaration does not enumerate
all alternative omitted fields accepted by serde defaults.

`ConnectionProfile` is checked against `ConnectionProfilePayload`, before the
existing desktop boundary validates a nonempty saved identifier. Save and
duplicate responses go through the same validation. History's SQLite status
field is open text in Rust; the history API explicitly rejects values outside
its existing finite frontend status domain. Fixed output choices for metadata
source, export status/stage and CSV selection use Rust serialized enums with
the same wire strings as before.

## Response coverage

Generated payloads cover session and query outcomes, retained result
metadata/progress/viewports, exact cells, copy/edit rows, search hits, row
versions, result limits, retained and full export outcomes/progress/options,
CSV preview/import results, connection drafts/secrets decisions/results,
metadata trees/search/relation details, active queries, query safety warnings,
ClickHouse analysis, history pages, SQL file outcomes and diagnostics. Nested
payloads derive their own declarations. Primitive and unit results are mapped
directly from the Rust command signatures.

`tests/ipc-contract.test.ts` checks generated response fields against the
frontend readers and checks frontend argument payload compatibility.
`tests/ipc-arguments.test.ts` includes compile-time negative examples for
command names, arguments and mock/result payloads. Its `@ts-expect-error`
directives fail typechecking if a contract becomes permissive. The generator
tests execute it against disposable Rust fixtures, including unsupported
syntax, stale exports, incorrect registration paths and comment/string text.

## UI mocks and remaining limits

`tests/ui/nativeMock.ts` provides command-specific fixture handlers with typed
arguments and results. Every Playwright spec that simulates app IPC uses this
boundary. The helper installs the bridge and the fixture in one browser init
script. Its runtime dispatch contains the string-key bridge cast. Fixtures
define their command behavior, with shared typed defaults for startup,
session cleanup and retained-result housekeeping. Missing app handlers fail
explicitly. A fixture can layer overrides over its original mock. Tauri
plugin messages use their own protocol types.

PostgreSQL EXPLAIN returns `serde_json::Value`: its generated command result is
`unknown`, with its existing runtime plan reader responsible for validation.
History status needs the explicit runtime narrowing described above. Response
compatibility remains directional: Rust output must fit the frontend reader,
which may have optional or local-only fields. TypeScript escape hatches such
as `any`, assertions, or dynamically loaded code can bypass compile-time
checks; these declarations are not runtime schemas. Numeric bounds,
nullability validity of server values and transport behavior remain enforced
and tested by Rust and the relevant frontend readers.
