import type { ConnectionProfile } from "../connections/types";
import type { ConsoleBinding } from "../editor/workspace";
import { parseRelationId } from "../metadata/tableData";
import { tableRouteMatches } from "./tableRoute";

export interface TableEditSource {
  engine: ConnectionProfile["engine"];
  nodeId: string;
}

export interface SelectEditSource extends TableEditSource {
  engine: "postgresql";
  from: string;
  sql: string;
  binding: ConsoleBinding;
  projection: string[];
}

export interface TableEditContextInput {
  profile?: Pick<
    ConnectionProfile,
    "id" | "engine" | "database" | "targetKey" | "readOnly"
  >;
  source?: TableEditSource;
  binding?: ConsoleBinding;
  session: {
    profileId: string;
    database: string | null;
    busy: boolean;
    checking: boolean;
    closing: boolean;
    connected: boolean;
    outcomeStatus?: string;
    latestResultId: string | null;
    result?: {
      resultId: string;
      tableNodeId?: string | null;
      status: string;
      sets: { rowVersions?: boolean }[];
    };
  };
  draft?: { nodeId: string; resultId: string | null };
}

type BlockReason = "route" | "result" | "versions" | "readOnly" | "session";
export type TableEditContext = {
  routeCurrent: boolean;
  ownsResult: boolean;
  ownsDrafts: boolean;
  versioned: boolean;
} & ({ state: "editable" } | { state: "blocked"; reason: BlockReason });

/** Resolve route, result and draft ownership once for both reads and writes. */
export function resolveTableEditContext(
  input: TableEditContextInput,
): TableEditContext {
  const { profile, source, binding, session, draft } = input;
  const result = session.result;
  const routeCurrent =
    !!profile &&
    !!source &&
    !!binding &&
    profile.engine === "postgresql" &&
    binding.profileId === session.profileId &&
    profile.id === session.profileId &&
    tableRouteMatches(profile, binding, source) &&
    parseRelationId(source.nodeId)?.database ===
      (session.database || profile.database);
  const ownsResult =
    routeCurrent &&
    session.outcomeStatus === "completed" &&
    result?.status === "completed" &&
    result.resultId === session.latestResultId &&
    result.tableNodeId === source?.nodeId &&
    (!draft || draft.nodeId === source?.nodeId);
  const ownsDrafts =
    ownsResult &&
    (!draft || draft.resultId === null || draft.resultId === result?.resultId);
  const versioned =
    ownsResult &&
    result?.sets.length === 1 &&
    result.sets[0]?.rowVersions === true;
  const reason: BlockReason | null = !routeCurrent
    ? "route"
    : !ownsResult
      ? "result"
      : !versioned
        ? "versions"
        : profile?.readOnly
          ? "readOnly"
          : session.busy ||
              session.checking ||
              session.closing ||
              !session.connected
            ? "session"
            : null;
  const ownership = { routeCurrent, ownsResult, ownsDrafts, versioned };
  return reason
    ? { ...ownership, state: "blocked", reason }
    : { ...ownership, state: "editable" };
}

export function sameEditSource(
  a: (TableEditSource & { binding: ConsoleBinding }) | undefined,
  b: TableEditSource & { binding: ConsoleBinding },
): boolean {
  return (
    !!a &&
    a.engine === b.engine &&
    a.nodeId === b.nodeId &&
    a.binding.profileId === b.binding.profileId &&
    a.binding.targetKey === b.binding.targetKey &&
    a.binding.database === b.binding.database
  );
}
