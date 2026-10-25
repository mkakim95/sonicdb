//! A table's structure as the table designer edits it. Read fresh from the
//! catalog on every request and never cached: a designer must diff against
//! the table as it is now. Text is exactly what the server's own deparsers
//! print, so an untouched item compares equal and produces no SQL.

use crate::connections::model::Engine;
use serde::Serialize;

pub(crate) mod clickhouse;
#[cfg(test)]
pub(crate) mod live_tests;
pub(crate) mod postgres;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum IdentityKind {
    Always,
    ByDefault,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum ForeignKeyAction {
    NoAction,
    Restrict,
    Cascade,
    SetNull,
    SetDefault,
}

impl ForeignKeyAction {
    /// `pg_constraint.confupdtype` and `confdeltype`.
    pub fn from_postgres(code: &str) -> Result<Self, String> {
        Ok(match code {
            "a" => Self::NoAction,
            "r" => Self::Restrict,
            "c" => Self::Cascade,
            "n" => Self::SetNull,
            "d" => Self::SetDefault,
            _ => return Err("PostgreSQL reported an unknown foreign key action.".into()),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureColumn {
    pub name: String,
    /// `format_type` on PostgreSQL, `system.columns.type` on ClickHouse.
    pub data_type: String,
    /// PostgreSQL only; a ClickHouse column says `Nullable(…)` in its type.
    pub not_null: bool,
    /// ClickHouse: DEFAULT, MATERIALIZED, ALIAS or EPHEMERAL. PostgreSQL: None.
    pub default_kind: Option<String>,
    pub default_expression: Option<String>,
    pub identity: Option<IdentityKind>,
    /// A PostgreSQL stored generated column's expression.
    pub generated: Option<String>,
    /// A PostgreSQL collation that differs from the type's, already quoted.
    pub collation: Option<String>,
    pub comment: Option<String>,
    /// The inside of a ClickHouse `CODEC(…)`.
    pub codec: Option<String>,
    /// Why the server will not let this column be renamed, retyped or dropped.
    pub locked: Option<String>,
}

/// A primary key or a unique key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureKey {
    pub name: String,
    pub primary: bool,
    pub columns: Vec<String>,
    pub definition: String,
    /// False when the key has options the designer cannot express.
    pub editable: bool,
    /// A foreign key elsewhere depends on this key's index.
    pub referenced: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureForeignKey {
    pub name: String,
    pub columns: Vec<String>,
    pub target_namespace: String,
    pub target_table: String,
    pub target_columns: Vec<String>,
    pub on_update: ForeignKeyAction,
    pub on_delete: ForeignKeyAction,
    pub deferrable: bool,
    pub initially_deferred: bool,
    pub definition: String,
    pub editable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureCheck {
    pub name: String,
    pub expression: String,
    pub definition: String,
    pub editable: bool,
}

/// A constraint shown by its definition alone: exclusion constraints and
/// constraint triggers. It can be renamed or dropped, never edited.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureConstraint {
    pub name: String,
    pub definition: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum IndexPart {
    Column(String),
    Expression(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct IndexKeyOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub order: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub nulls: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub operator_class: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StructureIndex {
    pub name: String,
    pub unique: bool,
    /// PostgreSQL access method, or a ClickHouse skipping index's TYPE.
    pub method: String,
    pub parts: Vec<IndexPart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub options: Option<Vec<IndexKeyOptions>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub include: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub valid: Option<bool>,
    pub predicate: Option<String>,
    /// ClickHouse GRANULARITY.
    pub granularity: Option<u32>,
    pub definition: String,
    pub editable: bool,
}

/// What a ClickHouse table's engine clause holds. Shown, not edited.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ClickHouseTable {
    pub engine_name: String,
    pub engine_clause: String,
    pub sorting_key: String,
    pub primary_key: String,
    pub partition_key: String,
    pub sampling_key: String,
}

/// Objects affected by removing one column. Catalog names, never executable SQL.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ColumnDependency {
    pub column: String,
    pub kind: String,
    pub name: String,
    pub automatic: bool,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TableStructure {
    pub engine: Engine,
    /// The database a console must connect to. ClickHouse: the namespace.
    pub database: String,
    pub namespace: String,
    pub name: String,
    pub comment: Option<String>,
    /// PostgreSQL ALTER needs ownership; ClickHouse checks rights per statement.
    pub owned: bool,
    pub columns: Vec<StructureColumn>,
    pub keys: Vec<StructureKey>,
    pub foreign_keys: Vec<StructureForeignKey>,
    pub checks: Vec<StructureCheck>,
    pub constraints: Vec<StructureConstraint>,
    pub indexes: Vec<StructureIndex>,
    /// `pg_get_partkeydef` of a partitioned parent.
    pub partition_key: Option<String>,
    pub clickhouse: Option<ClickHouseTable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub column_dependencies: Option<Vec<ColumnDependency>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub relation_names: Option<Vec<String>>,
}
