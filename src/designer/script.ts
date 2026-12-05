/** Why a change deserves a second look before it runs. */
export type WarningKind =
  | "dropColumn"
  | "typeChange"
  | "setNotNull"
  | "addNotNull"
  | "rebuildIndex"
  | "dropReferencedKey"
  | "notOwner"
  | "mutation"
  | "nonAtomic"
  | "identityStart"
  | "codec"
  | "indexBuild"
  | "duplicateIndex";

export interface DesignWarning {
  kind: WarningKind;
  message: string;
}

/** The statements a draft becomes, each ending in `;`, and the warnings. */
export interface DesignScript {
  statements: string[];
  sql: string;
  warnings: DesignWarning[];
  dropsColumnOrConstraint: boolean;
}

export function script(
  statements: string[],
  warnings: DesignWarning[],
  dropsColumnOrConstraint = false,
): DesignScript {
  return {
    statements,
    sql: statements.length ? `${statements.join("\n")}\n` : "",
    warnings,
    dropsColumnOrConstraint,
  };
}
