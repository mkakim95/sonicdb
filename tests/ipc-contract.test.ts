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
  ConnectionDraft,
  ConnectionTestResult,
  DeleteConnectionResult,
  PasswordChange,
  SaveConnectionResult,
} from "../src/connections/types";
import type { CommandArgs, CommandResult } from "../src/ipc/commands";
import type {
  MetadataChildren,
  MetadataNode,
  MetadataSearchResult,
  ObjectCapabilities,
  RelationInfo,
} from "../src/metadata/types";
import type { MetadataNode as GeneratedMetadataNode } from "../src/ipc/generated/MetadataNode";
import type { ObjectCapabilities as GeneratedObjectCapabilities } from "../src/ipc/generated/ObjectCapabilities";
import type { ActiveQuery } from "../src/queries/monitor";
import type {
  DatabaseDiagnostics,
  DiagnosticSection,
} from "../src/queries/monitor";
import type { ClickHouseAnalysis } from "../src/queries/analysis";
import type { CsvPreview } from "../src/queries/csvImport";
import type {
  ExportOptions,
  FullExportOutcome,
  FullExportProgress,
} from "../src/queries/fullExport";
import type { HistoryEntry } from "../src/queries/history";
import type { QueryWarning } from "../src/queries/safety";
import type {
  SqlFileBinding,
  SqlFileOpenResult,
  SqlFileSaveResult,
} from "../src/editor/sqlFiles";
import type { DiagnosticSnapshot } from "../src/platform/desktop";
import type {
  EditRow,
  CopyCell,
  ExactCellChunk,
  ExportOutcome,
  FoundCell,
  ResultDescriptor,
  ResultLimits,
  ResultProgress,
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
  it("checks connection argument payloads and result wrappers", () => {
    expectTypeOf<ConnectionDraft>().toExtend<
      CommandArgs<"save_connection">["draft"]
    >();
    expectTypeOf<PasswordChange>().toEqualTypeOf<
      CommandArgs<"save_connection">["password"]
    >();
    expectTypeOf<CommandResult<"save_connection">>().toExtend<
      Omit<SaveConnectionResult, "profile"> & {
        profile: ConnectionProfilePayload;
      }
    >();
    expectTypeOf<
      CommandResult<"delete_connection">
    >().toExtend<DeleteConnectionResult>();
    expectTypeOf<
      CommandResult<"test_connection">
    >().toExtend<ConnectionTestResult>();
  });
  it("checks result reading, searching, copying and export payloads", () => {
    expectTypeOf<CommandResult<"result_progress">>().toExtend<ResultProgress>();
    expectTypeOf<CommandResult<"result_cell">>().toExtend<ExactCellChunk>();
    expectTypeOf<CommandResult<"result_copy_range">>().toExtend<CopyCell[][]>();
    expectTypeOf<CommandResult<"result_find">>().toExtend<FoundCell | null>();
    expectTypeOf<
      CommandArgs<"set_result_limits">["limits"]
    >().toEqualTypeOf<ResultLimits>();
    expectTypeOf<
      CommandResult<"export_result_csv">
    >().toExtend<ExportOutcome>();
    expectTypeOf<
      CommandResult<"export_result_json">
    >().toExtend<ExportOutcome>();
    expectTypeOf<ExportOptions>().toExtend<
      CommandArgs<"export_query">["options"]
    >();
    expectTypeOf<CommandResult<"export_query">>().toExtend<FullExportOutcome>();
    expectTypeOf<
      CommandResult<"query_export_progress">
    >().toExtend<FullExportProgress | null>();
    expectTypeOf<CommandResult<"preview_csv_import">>().toExtend<CsvPreview>();
    expectTypeOf<CommandResult<"import_csv">>().toExtend<{
      rowsImported: number;
    }>();
  });
  it("checks metadata, monitoring, safety and analysis payloads", () => {
    expectTypeOf<
      CommandResult<"metadata_children">
    >().toExtend<MetadataChildren>();
    expectTypeOf<
      CommandResult<"metadata_search">
    >().toExtend<MetadataSearchResult>();
    expectTypeOf<CommandResult<"metadata_relation">>().toExtend<RelationInfo>();
    expectTypeOf<CommandResult<"metadata_enum_labels">>().toEqualTypeOf<
      string[]
    >();
    expectTypeOf<GeneratedMetadataNode>().toExtend<MetadataNode>();
    expectTypeOf<GeneratedObjectCapabilities>().toEqualTypeOf<ObjectCapabilities>();
    expectTypeOf<CommandResult<"list_active_queries">>().toExtend<
      ActiveQuery[]
    >();
    expectTypeOf<
      CommandResult<"database_diagnostics">
    >().toEqualTypeOf<DatabaseDiagnostics>();
    expectTypeOf<
      CommandArgs<"database_diagnostics">["section"]
    >().toEqualTypeOf<DiagnosticSection>();
    expectTypeOf<CommandResult<"query_safety">>().toExtend<QueryWarning[]>();
    expectTypeOf<
      CommandResult<"analyze_clickhouse_query">
    >().toExtend<ClickHouseAnalysis>();
  });
  it("checks history fields before status validation, SQL files and diagnostics", () => {
    // Stored history status is open text in Rust. historyApi validates it at
    // runtime; history-ipc.test.ts proves unsupported statuses are rejected.
    expectTypeOf<
      CommandResult<"query_history_page">["entries"][number]
    >().toExtend<Omit<HistoryEntry, "status">>();
    expectTypeOf<
      CommandResult<"query_history_page">["nextCursor"]
    >().toEqualTypeOf<number | null>();
    expectTypeOf<SqlFileBinding>().toEqualTypeOf<
      CommandArgs<"save_sql_file">["file"]
    >();
    expectTypeOf<
      CommandResult<"open_sql_file">
    >().toExtend<SqlFileOpenResult>();
    expectTypeOf<
      CommandResult<"save_sql_file">
    >().toExtend<SqlFileSaveResult>();
    expectTypeOf<
      CommandResult<"diagnostics_snapshot">
    >().toExtend<DiagnosticSnapshot>();
  });
});
