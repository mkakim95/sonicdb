# M1.3 result representation and IPC

Implementation follows [ADR-002](ADR/ADR-002-result-type-system.md), [ADR-003](ADR/ADR-003-result-lifecycle.md), [ADR-004](ADR/ADR-004-postgres-large-results.md) and [ADR-006](ADR/ADR-006-clickhouse-transport.md). Verification status lives in [the M1 tracker](../tasks/M1.md).

## Exact storage

Rust stores NULL, exact UTF-8 text or native binary bytes. Column descriptors preserve database type identity separately from cell display. No exact integer or decimal crosses IPC as a JavaScript number. This delivery uses canonical text/binary fallbacks; Arrow storage is not implemented.

| Source | Representation |
|---|---|
| PostgreSQL simple-query values | Server text output, preserving exact bigint/numeric, numeric special values, timestamp infinity, arrays, JSON, ranges and extension output |
| PostgreSQL type identity | RowDescription OID and type modifier; known built-in type names, numeric precision/scale where supplied; unknown OIDs explicitly labelled `oid:<OID>` |
| PostgreSQL nullability | Unknown (`null` in descriptor); each actual SQL NULL is represented separately |
| ClickHouse integers through 256 bits and Decimal | Exact base-10 text, including signed values and scale |
| ClickHouse String | Exact text when UTF-8, otherwise native bytes; NULL remains distinct from empty values |
| ClickHouse FixedString | Native bytes, retaining trailing zero bytes |
| ClickHouse Date/Date32 | Exact days since Unix epoch, with original type retained |
| ClickHouse DateTime/DateTime64 | Exact scaled seconds since Unix epoch, with original precision/timezone declaration retained |
| ClickHouse nested values and UUID | Native RowBinary bytes, exposed as hex; recursive type declaration retained |
| ClickHouse Enum | Exact numeric enum value plus original declaration containing labels |

Calendar/timezone display and structured inspection are separate presentation work. PostgreSQL session-formatted text is retained as received; this block does not query catalogs to resolve custom type names, infer NOT NULL constraints, or normalize session formatting. Unsupported ClickHouse type declarations fail explicitly. All-zero-width schemas such as `Tuple()` are rejected because RowBinary does not encode their row count.

## Bounded access

`execute_query` returns a result descriptor, including independent sets/columns and retained row/byte counts. It does not return rows. Replacement in an owning editor tab, explicit release, disconnect and tab close release stored result data. Inactive results can be evicted; descriptors expose `evicted`, and returning to the tab refreshes that state.

- `result_descriptor(resultId)` returns bounded metadata.
- `result_viewport(resultId, setIndex, rowStart, rowCount, columnStart, columnCount)` returns up to 200 rows, 64 columns and 2,048 cells. Text is limited to 256 KiB overall and 1,024 bytes per cell; the shared byte budget is distributed fairly across the returned rectangle, so each nonempty cell gets a preview. Each cell carries NULL/truncation/encoding flags.
- `result_cell(resultId, setIndex, rowIndex, columnIndex, offset, maxBytes)` reads an exact chunk of at most 65,536 source bytes. Text offsets are UTF-8 byte boundaries; binary chunks use hex. `nextOffset` and `totalBytes` support bounded continuation without downloading the entire value.
- `set_result_active` supplies visibility preference for eviction; frontend updates it when the active tab changes.
- `release_result` releases a terminal result; running operations must be cancelled/closed first.
- `set_result_limits({maxRows, queryBytes, globalBytes})` configures runtime budgets. The initial defaults are 100,000 rows / 64 MiB per query and 256 MiB globally. Accepted ranges are 1–1,000,000 rows, 1 KiB–64 MiB per query, and at least the per-query budget up to 256 MiB globally. Reductions below already retained data are rejected. Settings are not persisted and have no preferences UI in M1.3.

Decoder and protocol buffers have separate safety caps; the result budget is retained decoded storage, not a process-footprint ceiling. PostgreSQL can temporarily own one additional decoded row per running query. ClickHouse bounds an incomplete row to 8 MiB, recursive types to 32 levels and nested element traversal to 100,000 elements. M1.5 still needs peak-memory and million-row benchmarks.

The viewport's byte limit counts text payload, not JSON escaping or envelope overhead; cell counts bound that overhead separately. The exact-cell limit counts source bytes, so binary hex can use twice that many text bytes.

## ClickHouse completion

Typed output requests RowBinaryWithNamesAndTypes with streaming HTTP. A valid `X-ClickHouse-Exception-Tag` is required; servers without this mechanism are rejected for typed execution. The stream is scanned for its exception marker across chunk boundaries before binary decoding. Completed HTTP framing and complete binary values are also required. HTTP 200 alone never finalizes a successful result.

Reference: [ClickHouse HTTP error framing](https://github.com/ClickHouse/clickhouse-docs/blob/main/docs/integrations/interfaces/http.md). Verified directly against the disposable ClickHouse 26.3 image: both a successful UInt64 response and an HTTP-200 late exception carry a 16-character tag; the late exception includes the tagged trailer and an incomplete chunked HTTP response.

## M1.4 presentation and export

The grid keeps one bounded read-ahead block and coalesces pending scroll targets. Exact inspector pages replace previous content; previews never become the authority for copy/export. `result_copy_cell({resultId,set,row,column})` returns the entire exact cell only when its encoded text is at most 1 MiB. NULL carries its own flag; binary uses hexadecimal.

`export_result_csv({resultId,set})` opens native macOS Save and returns `{status,rowsExported,incomplete,resultStatus}`; no file path or result bytes pass through JavaScript. Rust streams generation-checked 64 KiB source pages to a temporary sibling file and atomically replaces the selected path after validation. Result release/replacement aborts in-progress reads; a release after final validation may race successful completion. CSV headers and non-NULL values are quoted, quotes doubled, records separated by CRLF. NULL is unquoted `\N`, empty text is `""`, literal `\N` remains quoted, and native binary is `\x` followed by exact hex. Incomplete status is shown in the UI; CSV contains retained rows only and no synthetic metadata rows.

`QueryOutcome.messages` contains bounded `{kind,text,sqlState,position,truncated}` records and `messagesTruncated`. PostgreSQL external positions count Unicode code points from the submitted SQL, not UTF-16 code units or a server-internal query. The UI adds the selection's original offset and highlights only while the original document snapshot remains current. Message text is capped at 8 KiB each / 64 KiB total / 128 entries; protocol capture is limited to a 16 KiB prefix per frame. Fields outside the captured prefix can be unavailable. Messages stay in memory and are not logged or persisted.

When a client row/byte limit, cancellation or timeout stops a ClickHouse query, the adapter sends a separate `KILL QUERY ... SYNC` and drains the original response concurrently, each bounded to five seconds. This avoids output backpressure blocking synchronous cancellation. A fully framed, correctly tagged cancellation/timeout trailer may confirm completion; malformed, oversized or incomplete trailers never do. If KILL succeeds but the original response remains unverified, the adapter drops that response and runs a five-second readiness check: `SELECT 1 FORMAT Null` with the same `session_id` and `session_check=1`. Only a verified, completely framed successful check restores reuse of that existing session. Missing, locked or expired sessions stay closed; the check neither creates a session nor upgrades the stopped query to `COMPLETED`. The complete stop-and-recovery path remains bounded to ten seconds.
