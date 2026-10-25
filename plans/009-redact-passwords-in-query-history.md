# Plan 009: Keep passwords out of recorded query history

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat 3425db4..HEAD -- src-tauri/src/history/ src-tauri/src/queries/mod.rs src-tauri/src/queries/sql_scan.rs README.md`
> It should print nothing. If any in-scope file changed since this plan was
> written, compare the "Current state" excerpts against the live code before
> proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW (history recording only; query execution is untouched)
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `3425db4`, 2026-10-25

## Why this matters

SonicDB records every submitted statement in query history verbatim and keeps
it for 90 days (`src-tauri/src/history/store.rs:11`). Statements that set
passwords are recorded too: `CREATE ROLE … PASSWORD '…'`, ClickHouse
`CREATE USER … IDENTIFIED BY '…'`, connection strings with `password=`. The
app's own object templates lead users to write them: the ClickHouse user
template contains `ALTER USER … IDENTIFIED WITH sha256_password BY
'replace_with_a_strong_password'` (`src-tauri/src/metadata/objects/clickhouse.rs:355`),
and the PostgreSQL role template tells users to "set one with ALTER ROLE ...
PASSWORD" (`src-tauri/src/metadata/objects/postgres_actions.rs:668`). Anyone
who opens History, or reads the history file, sees the plaintext password.
The file itself is well protected (mode 0600, `secure_delete`, a per-profile
off switch), but a secret should not be stored at all. The `mysql` client
solves the same problem with a default history-ignore pattern
(`*IDENTIFIED*:*PASSWORD*`).

After this plan, history keeps every statement, but each string literal in a
password position is replaced by the comment `/* password removed by SonicDB */`.
All segments of a continued password literal are removed together, so recall
cannot silently set a password to a surviving suffix or a placeholder value.
The marker is a comment, not a replacement credential; review and retype
redacted statements before running them again. Entries already stored are
cleaned once, when the history file is upgraded.

## Current state

Files involved:

- `src-tauri/src/history/mod.rs` — `record()` builds the entry that is stored.
  The SQL goes in unchanged at line 84:

  ```rust
  // src-tauri/src/history/mod.rs:75-86
  let entry = store::NewEntry {
      profile: profile_id.to_string(),
      target_key,
      // …
      database: database.unwrap_or(draft.database),
      sql,
      started_at_ms,
  ```

  `draft` is the profile's `ConnectionDraft` (it has `draft.engine`), read at
  line 69. `draft.database` is moved at line 83, so read `draft.engine` before
  that line or borrow it (`&draft.engine`) before the struct literal.
- `src-tauri/src/queries/completion.rs:112` — the only caller of
  `crate::history::record`. Do not change it.
- `src-tauri/src/queries/sql_scan.rs` — the lexer that the read-only gate and
  the dangerous-SQL warning already use. Its API (all `pub(super)`, so only
  usable inside `src-tauri/src/queries/`):

  ```rust
  // src-tauri/src/queries/sql_scan.rs:5-21
  pub(super) enum Token<'a> {
      Word(&'a str),       // keywords and bare identifiers
      Identifier(&'a str), // "quoted" or `quoted` names, without the quotes
      Value(&'a str),      // '…' or $tag$…$tag$ contents, WITHOUT delimiters
      Symbol(u8),          // any other single byte, including b';' and b'='
  }
  impl Token<'_> { pub fn is_word(&self, expected: &str) -> bool }  // ASCII case-insensitive
  pub(super) fn scan<'a>(sql: &'a str, engine: &Engine) -> Result<Vec<Token<'a>>, ()>
  ```

  Comments are skipped (no token). `scan` returns `Err(())` for an unclosed
  quote, comment or dollar quote. A `Value` slice borrows from `sql`, so its
  byte offset is `value.as_ptr() as usize - sql.as_ptr() as usize`. For a
  single-quoted string, the opening quote is the byte just before that offset
  and the closing quote is the byte just after the slice. For a dollar-quoted
  string (`$$…$$` or `$tag$…$tag$`), the same marker sits on both sides.
- `src-tauri/src/queries/mod.rs` — declares the submodules (`mod sql_scan;` at
  line 18, `pub(crate) mod csv_import;` at line 6). A new module that history
  can call must be `pub(crate) mod`.
- `src-tauri/src/history/store.rs` — the SQLite store.
  - `SCHEMA` (lines 93-102) creates the table and ends with
    `PRAGMA user_version = 2;`.
  - `HistoryStore::open` (lines 159-169) migrates by version:

    ```rust
    match version {
        0 => db.execute_batch(SCHEMA).map_err(|_| STORAGE_ERROR)?,
        1 => db.execute_batch("BEGIN IMMEDIATE; ALTER TABLE query_history ADD COLUMN target_key TEXT; PRAGMA user_version = 2; COMMIT;").map_err(|_| STORAGE_ERROR)?,
        2 => (),
        // A file a later version wrote is left alone rather than rewritten
        // under a schema this build happens to expect.
        _ => return Err(STORAGE_ERROR.into()),
    }
    ```

  - Test `a_new_file_opens_at_version_two_and_a_later_version_is_refused`
    (line 430) asserts version 2 and then sets version 3 to prove a later
    version is refused. It must move to 3 and 4.
  - Test `upgrading_legacy_history_preserves_sql_without_inventing_a_target`
    (line 447) builds a version-1 file by hand. Use it as the pattern for the
    new migration test.
- `src-tauri/src/history/wiring_tests.rs` — end-to-end tests against a mock
  `AppHandle`. `a_submission_that_never_connected_is_recorded_with_its_profile_and_database`
  (line 46) saves a profile that points at port 9, runs a statement that fails
  to connect, and reads it back from history. Copy it for the wiring test.
- `README.md` — the "Query history" section describes what is recorded. Find
  it with `grep -n "history" README.md`.

Conventions:

- Comments explain *why*, in full sentences, in the voice of the surrounding
  code (see the comments in `history/mod.rs` and `sql_scan.rs`). Match it.
  Comments, test names and messages are English (`AGENTS.md`).
- Rust unit tests live in a `#[cfg(test)] mod tests` at the bottom of the same
  file, with descriptive snake_case names that read as sentences.
- No new crates. `regex` is not a dependency; do not add it.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Rust tests (one module) | `cargo test --manifest-path src-tauri/Cargo.toml --locked redact` | all pass |
| Rust tests (history) | `cargo test --manifest-path src-tauri/Cargo.toml --locked history` | all pass |
| All Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --locked` | all pass, live tests ignored |
| Normalize generated IPC files | `node scripts/generate-ipc.mjs` | exit 0 |
| Rust format | `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check` | exit 0 |
| Clippy | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` | exit 0 |
| Frontend checks | `npm run check` | exit 0 |
| Prettier | `npm run format:check` | exit 0 |

**Important:** any `cargo test` run re-exports the ts-rs bindings into
`src/ipc/generated/` and can leave trailing whitespace there. After each
`cargo test`, run `node scripts/generate-ipc.mjs`. `git status --short src/ipc/generated`
must then print nothing, because this plan changes no IPC type. If it prints
files, run `git checkout -- src/ipc/generated` and continue.

## Scope

**In scope** (the only files you should modify):

- `src-tauri/src/queries/redact.rs` (create)
- `src-tauri/src/queries/mod.rs` (one `pub(crate) mod redact;` line)
- `src-tauri/src/history/mod.rs`
- `src-tauri/src/history/store.rs`
- `src-tauri/src/history/wiring_tests.rs`
- `README.md` (the query history section only)
- `plans/README.md` (status row)

**Out of scope** (do NOT touch):

- `src-tauri/src/queries/sql_scan.rs` — shared by the read-only gate and the
  dangerous-SQL warning. Read it, never change it. If redaction seems to need
  a lexer change, that is a STOP condition.
- `src-tauri/src/queries/completion.rs`, `src-tauri/src/queries/commands.rs` —
  the statement sent to the server must stay exactly what the user wrote.
  Only the copy that history stores is redacted.
- The object templates in `src-tauri/src/metadata/objects/` — they are the
  reason for this plan, not part of the fix.
- Any frontend file. The history dialog shows whatever the store returns.
- `error_summary`. Server error messages for these statements do not echo the
  literal, and changing them is not part of this plan.

## Git workflow

- Branch: `advisor/009-redact-history-passwords`
- One commit per step, conventional-commit subjects as in `git log`
  (for example `fix: keep passwords out of query history`). Each body ends
  with a `Validation:` paragraph listing the checks that ran, as the existing
  commits do.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the redaction function with its tests

Create `src-tauri/src/queries/redact.rs` and register it in
`src-tauri/src/queries/mod.rs` with `pub(crate) mod redact;` next to the other
module declarations.

Public surface (all three items are `pub(crate)`):

```rust
use super::sql_scan::{scan, Token};
use crate::connections::model::Engine;

/// Replaces a string literal that sits in a password position.
pub(crate) const REMOVED: &str = "/* password removed by SonicDB */";

/// Stored instead of a statement that mentions a password but cannot be
/// tokenized, so no part of it can be shown to be safe.
pub(crate) const UNREADABLE: &str =
    "-- SonicDB did not keep this statement: it mentions a password and could not be read.";

/// What history may keep of one submission.
pub(crate) fn for_history(sql: &str, engine: &Engine) -> String
```

Behaviour of `for_history`, in this order:

1. **Fast path.** If `sql` contains none of `password`, `identified` and
   `://` (ASCII case-insensitive), and cannot contain PostgreSQL continued
   strings (no newline or fewer than four single quotes), return
   `sql.to_string()` unchanged. Continued literals must still be scanned: a
   connection keyword itself can be split as `'pass'\n'word=secret'`. Most statements take this path; only
   statements that can hold credentials need tokenization. `://` is needed because a URL password
   (`postgresql://u:secret@h`) contains neither keyword.
2. Call `scan(sql, engine)`. On `Err(())`, return `UNREADABLE.to_string()`.
3. Walk the tokens and collect the `Value` tokens to remove:
   - **Rule A, `PASSWORD` literal:** a `Word` equal to `PASSWORD` followed by a
     string-literal group, optionally with one `Symbol(b'=')` in between.
     Recognize an adjacent PostgreSQL `E` or `U&` prefix before the `Value`;
     the scanner emits these prefixes as separate tokens. A group includes
     all single-quoted continuation segments separated only by whitespace
     or comments containing a newline, and an optional `UESCAPE` clause.
     Quoted column names equal to `password` are sensitive too. This covers
     PostgreSQL `[ENCRYPTED] PASSWORD '…'`, `OPTIONS (password '…')`,
     ClickHouse named collections (`password = '…'`), and an application
     column named `password` (`SET password = '…'`). Removing the last one is
     intended: such a column holds a secret too.
   - **Rule B, `IDENTIFIED … BY` literal:** after a `Word` equal to
     `IDENTIFIED`, the first `Word` equal to `BY` in the same statement, when
     followed by a string-literal group. Keep recognizing later `BY` groups
     in that statement too (multiple authentication methods/passwords). A
     `Symbol(b';')` ends the statement and clears the pending `IDENTIFIED`.
     This covers ClickHouse
     `IDENTIFIED BY '…'` and `IDENTIFIED WITH <method> BY '…'`.
   - **Rule C, credentials inside a literal:** any `Value` whose text contains
     a `password` key followed by optional ASCII whitespace and `=`
     (ASCII case-insensitive), as in libpq connection strings
     (`CREATE SUBSCRIPTION … CONNECTION 'host=… password=…'`), or a URL with
     a password, meaning `://`, then `user:secret@`, before the next `/`.
     Write a small private helper `url_has_password(value: &str) -> bool`:
     find `://`. In the text after it, up to the first `/` or the end, look
     for `@`. Return true when the part before that `@` contains `:`.
4. Build the result by copying `sql` and replacing each collected literal
   group **including its delimiters and every continuation segment** with
   `REMOVED`. Redact the whole group when any segment matches Rule C too:
   - Compute `start = value.as_ptr() as usize - sql.as_ptr() as usize` and
     `end = start + value.len()`.
   - If `sql.as_bytes()[start - 1] == b'\''`, the literal is
     `start - 1 .. end + 1`. Include an adjacent `E` or `U&` prefix in the
     range. Merge continued single-quoted segments before replacing: removing
     only `'first'` from `PASSWORD 'first'\n'second'` would otherwise leave
     a valid command that sets the password to `second`.
   - Otherwise it is dollar-quoted. `sql.as_bytes()[start - 1]` is `b'$'`.
     Walk backwards from `start - 2` over tag bytes (ASCII alphanumeric, `_`
     or ≥128) to the opening `$`. The marker is that `$` through `start - 1`,
     and the literal is `opening .. end + marker.len()`.
   - A literal can match two rules (`password 'password=x'`), so collect
     ranges into a sorted, deduplicated `Vec<(usize, usize)>`.
   - Replace from the last range to the first, so earlier offsets stay valid.

Then write the tests in the same file (`#[cfg(test)] mod tests`). Each case
asserts the exact output and also asserts that the secret text is absent.
Use `Engine::PostgreSql` unless the case says ClickHouse.

| Input | Expected output |
|---|---|
| `CREATE ROLE app LOGIN PASSWORD 'hunter2'` | `CREATE ROLE app LOGIN PASSWORD /* password removed by SonicDB */` |
| `ALTER USER app WITH ENCRYPTED PASSWORD 'it''s'` | `ALTER USER app WITH ENCRYPTED PASSWORD /* password removed by SonicDB */` |
| `ALTER ROLE app PASSWORD E'escape-secret'` | `ALTER ROLE app PASSWORD /* password removed by SonicDB */` |
| `ALTER ROLE app PASSWORD U&'unicode-secret'` | `ALTER ROLE app PASSWORD /* password removed by SonicDB */` |
| `ALTER ROLE app PASSWORD 'first-part'\n'second-part'` | `ALTER ROLE app PASSWORD /* password removed by SonicDB */` (neither segment survives) |
| `CREATE SUBSCRIPTION s CONNECTION 'host=h password = spaced-secret' PUBLICATION p` | the entire connection literal is replaced |
| `SELECT 'host=h password='\n'continued-secret'` | the entire continued literal is replaced |
| `ALTER ROLE app PASSWORD NULL` | unchanged |
| `ALTER ROLE app PASSWORD $$p1$$` | `ALTER ROLE app PASSWORD /* password removed by SonicDB */` |
| `ALTER ROLE app PASSWORD $k$p2$k$` | `ALTER ROLE app PASSWORD /* password removed by SonicDB */` |
| `CREATE USER MAPPING FOR app SERVER s OPTIONS (user 'u', password 'p3')` | `… OPTIONS (user 'u', password /* password removed by SonicDB */)` |
| `CREATE SUBSCRIPTION s CONNECTION 'host=h dbname=d password=p4' PUBLICATION p` | `CREATE SUBSCRIPTION s CONNECTION /* password removed by SonicDB */ PUBLICATION p` |
| `SELECT dblink_connect('postgresql://u:p5@h/db')` | `SELECT dblink_connect(/* password removed by SonicDB */)` |
| `UPDATE accounts SET password = 'p6' WHERE id = 1` | `UPDATE accounts SET password = /* password removed by SonicDB */ WHERE id = 1` |
| `SELECT password FROM accounts` | unchanged |
| `SELECT 'password reset'` | unchanged |
| `SELECT 'password help: https://example.test/a:b@c'` | unchanged (no `password=`, and the `@` comes after the first `/`) |
| `SELECT 'https://example.test/'` | unchanged (a URL without credentials) |
| ClickHouse: `CREATE USER u IDENTIFIED WITH sha256_password BY 'p7'` | `CREATE USER u IDENTIFIED WITH sha256_password BY /* password removed by SonicDB */` |
| ClickHouse: `ALTER USER u IDENTIFIED BY 'p8\'q'` | `ALTER USER u IDENTIFIED BY /* password removed by SonicDB */` |
| ClickHouse: `CREATE USER u IDENTIFIED WITH no_password` | unchanged |
| ClickHouse: `CREATE USER a IDENTIFIED BY 'p9'; SELECT 'by'` | `CREATE USER a IDENTIFIED BY /* password removed by SonicDB */; SELECT 'by'` |
| `ALTER ROLE app PASSWORD 'unterminated` | exactly `UNREADABLE` |
| `SELECT 'café ✓'` | unchanged (byte-identical) |
| `SELECT 1` | unchanged |

Also cover comments between continuation segments, lowercase `e`, Unicode
escapes with `UESCAPE`, repeated ClickHouse `BY` groups, quoted password
column names, empty/dollar-quoted values, and idempotence of redaction.

Also add one test that two literals in one statement are both removed and the
text between them is preserved:
`CREATE USER MAPPING FOR a SERVER s OPTIONS (password 'x1'); ALTER ROLE b PASSWORD 'x2'`.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked redact`
→ all new tests pass. Then run `node scripts/generate-ipc.mjs`, then
`git status --short src/ipc/generated` → prints nothing.

### Step 2: Redact at record time

In `src-tauri/src/history/mod.rs`, replace `sql,` in the `NewEntry` literal
with:

```rust
// History is for recall, and a recalled password is a leaked one. The server
// received the statement exactly as written; only this copy is redacted.
sql: crate::queries::redact::for_history(&sql, &outcome.session.engine),
```

Compute the cleaned SQL before constructing the entry and keep `sql,` in
the literal. The current saved profile may have been edited while an existing
session was running, so its engine is not the submission engine. Use
`outcome.session.engine`; when no database was reached and the saved engine
differs, also clean under that engine conservatively (credential failure can
precede the session learning the attempted engine). Add a wiring regression
that retains a PostgreSQL outcome, edits the profile to ClickHouse, records
a PostgreSQL continued password, and verifies no suffix survives.

Add a wiring test in `src-tauri/src/history/wiring_tests.rs` modelled on
`a_submission_that_never_connected_is_recorded_with_its_profile_and_database`:
save `unreachable_draft()`, run `ALTER ROLE probe PASSWORD 'wiring-secret'`,
read page 1 of history, and assert that `entry.sql_preview` does not contain
`wiring-secret` and does contain `/* password removed by SonicDB */`. Also call
`super::query_history_sql` for that entry's id and assert the same of the full
text.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked history`
→ all pass, including the new wiring test. Then `node scripts/generate-ipc.mjs`
and `git status --short src/ipc/generated` → nothing.

### Step 3: Clean entries recorded before this change

In `src-tauri/src/history/store.rs`:

1. Change `SCHEMA` to end with `PRAGMA user_version = 3;`. A new file has
   nothing to clean.
2. Restructure the version handling in `HistoryStore::open` so the steps chain
   (0 → 3 directly; 1 → 2 → 3; 2 → 3; 3 → nothing; anything above 3 is
   refused):

   ```rust
   let mut version = version;
   if version == 0 {
       db.execute_batch(SCHEMA).map_err(|_| STORAGE_ERROR)?;
       version = 3;
   }
   if version == 1 {
       db.execute_batch("BEGIN IMMEDIATE; ALTER TABLE query_history ADD COLUMN target_key TEXT; PRAGMA user_version = 2; COMMIT;").map_err(|_| STORAGE_ERROR)?;
       version = 2;
   }
   if version == 2 {
       redact_stored(&db)?;
       version = 3;
   }
   if version != 3 {
       // A file a later version wrote is left alone rather than rewritten
       // under a schema this build happens to expect.
       return Err(STORAGE_ERROR.into());
   }
   ```

3. Add a private `fn redact_stored(db: &Connection) -> Result<(), String>`:
   - Start `rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)`,
     the same way `append` does at line 201.
   - Stream `SELECT id, sql FROM query_history` and let the redactor own
     the fast path. A SQL keyword prefilter would miss a connection keyword
     split across continuation segments.
   - Stored rows do not record their engine. For each row, compute
     `let pg = for_history(&sql, &Engine::PostgreSql);` then
     `let cleaned = for_history(&pg, &Engine::ClickHouse);`. Each pass removes
     what it can recognise. `UPDATE query_history SET sql = ?1 WHERE id = ?2`
     only when `cleaned != sql`. Count the updated rows.
   - `PRAGMA user_version = 3`, then commit.
   - After the commit, run `VACUUM` only if at least one row changed.
     `secure_delete` overwrites freed pages, and `VACUUM` rewrites the file so
     the old text does not survive in a free page. `VACUUM` cannot run inside a
     transaction, which is why it comes after the commit.
4. Update the test at line 430: rename it to
   `a_new_file_opens_at_version_three_and_a_later_version_is_refused`, assert
   version 3, and set `PRAGMA user_version = 4` to prove refusal.
5. Add the test `upgrading_to_version_three_removes_stored_passwords`,
   following the hand-built file in
   `upgrading_legacy_history_preserves_sql_without_inventing_a_target`: create
   a version-2 table (the `SCHEMA` columns, including `target_key`), insert
   rows including prefix, continuation and spaced-connection cases,
   `CREATE ROLE a PASSWORD 'old-secret'`, ClickHouse-style
   `CREATE USER b IDENTIFIED BY 'old\'secret'` and `SELECT 42`, then open the
   store. Assert that neither secret appears in `store.sql(id)`, that
   `SELECT 42` is byte-identical, and that the version is now 3.
6. Check that the version-1 upgrade test still passes, since it now goes 1 → 2 → 3.

**Verify**: `cargo test --manifest-path src-tauri/Cargo.toml --locked history`
→ all pass. Then `node scripts/generate-ipc.mjs` and
`git status --short src/ipc/generated` → nothing.

### Step 4: Document it

In `README.md`, in the paragraph that says what history records, describe redaction in the README's plain style:

> String literals in password positions (`PASSWORD '…'`, `IDENTIFIED … BY '…'`,
> and literals that contain a `password = …` setting or a URL password)
> are replaced by
> `/* password removed by SonicDB */` before a statement is recorded. Such a
> statement should be reviewed and its password retyped before reuse.
> PostgreSQL escape strings and all segments of continued literals are covered.
> Passwords inside SQL
> comments are not detected.

**Verify**: `grep -n "password removed by SonicDB" README.md` → one match.

### Step 5: Full gate

Run, in order: `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`,
`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings`,
`cargo test --manifest-path src-tauri/Cargo.toml --locked`,
`node scripts/generate-ipc.mjs`, `npm run check`, `npm run format:check`.

**Verify**: every command exits 0, and `git status --short` lists only the
in-scope files.

## Test plan

- `src-tauri/src/queries/redact.rs`: the table in Step 1 plus the prefix, continuation,
  whitespace, repeated-authentication, idempotence and two-literal cases, each
  asserting the exact output and the secret's absence.
- `src-tauri/src/history/wiring_tests.rs`: one end-to-end test that a recorded
  statement is redacted in both the page preview and the full text.
- `src-tauri/src/history/store.rs`: the version test moved to 3/4, and one
  migration test for stored rows.
- Pattern: the existing tests in `store.rs` (lines 429-467) and
  `wiring_tests.rs` (line 46).

## Done criteria

- [ ] `cargo test --manifest-path src-tauri/Cargo.toml --locked` exits 0, and
      `cargo test … redact` runs at least 20 tests
- [ ] `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings` exits 0
- [ ] `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check` exits 0
- [ ] `npm run check` and `npm run format:check` exit 0
- [ ] `git diff 3425db4 -- src-tauri/src/queries/sql_scan.rs src-tauri/src/queries/completion.rs src-tauri/src/queries/commands.rs` is empty
- [ ] `git status --short src/ipc/generated` is empty
- [ ] `grep -n "for_history" src-tauri/src/history/mod.rs` → execution-engine redaction plus the never-connected fallback
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `scan` does not return `Value` slices that borrow from the input (the
  pointer-offset computation in Step 1 would be wrong), or `Token` has gained
  or lost variants.
- A Step 1 case cannot pass without changing `sql_scan.rs`.
- `HistoryStore::open` no longer matches the excerpt (for example, a version 3
  already exists for another purpose).
- `cargo test` changes any file under `src/ipc/generated/` that
  `node scripts/generate-ipc.mjs` does not restore.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Redaction is lexical and keyword-based. Not covered, by design: passwords
  in SQL comments, positional credentials in ClickHouse table functions
  (`postgresql('host', 'db', 'tbl', 'user', 'secret')`, `s3(url, key, secret)`),
  and PostgreSQL functions such as `pgp_sym_encrypt(data, 'key')`. A reviewer
  can extend `for_history` with more rules; each rule needs a test row.
- If `sql_scan.rs` ever changes how it reports `Value` tokens (for example,
  decoding escapes into an owned `String`), the offset arithmetic in
  `redact.rs` breaks. The Step 1 tests for doubled quotes, backslash escapes
  and dollar quotes catch that.
- Downgrade: a build from before this plan refuses a version-3 history file
  (`_ => Err(STORAGE_ERROR)`), so after a downgrade history is unavailable
  until the file is deleted. This is the existing forward-compatibility rule,
  not a new one.
- Follow-up deliberately left out: an optional per-profile "never record
  statements that mention passwords" switch. Plain redaction covers the risk.
