//! One ClickHouse table as the designer edits it, from the system tables.
//! Names travel as typed parameters, never inside the statement.

use super::{ClickHouseTable, IndexPart, StructureColumn, StructureIndex, TableStructure};
use crate::connections::model::Engine;
use crate::metadata::clickhouse::{text, ClickHouseCatalog};

pub const TABLE_SQL: &str = "SELECT engine, engine_full, sorting_key, primary_key, \
partition_key, sampling_key, comment FROM system.tables \
WHERE database = {namespace:String} AND name = {relation:String} \
LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const COLUMNS_SQL: &str = "SELECT name, type, default_kind, default_expression, comment, \
compression_codec, is_in_sorting_key, is_in_primary_key, is_in_partition_key, is_in_sampling_key \
FROM system.columns WHERE database = {namespace:String} AND table = {relation:String} \
ORDER BY position LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const INDEXES_SQL: &str = "SELECT name, expr, type_full, granularity \
FROM system.data_skipping_indices WHERE database = {namespace:String} AND table = {relation:String} \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";
pub const TYPES_SQL: &str = "SELECT name FROM system.data_type_families WHERE alias_to = '' \
ORDER BY name LIMIT {limit:UInt32} FORMAT JSONCompactEachRow";

const LIMIT: usize = 1000;

/// `CODEC(ZSTD(3))` as `ZSTD(3)`, which is what the dialog edits.
pub fn strip_codec(text: &str) -> Option<String> {
    let inner = text.strip_prefix("CODEC(")?.strip_suffix(')')?;
    (!inner.is_empty()).then(|| inner.to_string())
}

fn flag(row: &[serde_json::Value], index: usize) -> bool {
    row.get(index).and_then(serde_json::Value::as_u64) == Some(1)
}

fn optional(text: String) -> Option<String> {
    (!text.is_empty()).then_some(text)
}

pub async fn read(
    catalog: &ClickHouseCatalog,
    namespace: &str,
    relation: &str,
) -> Result<TableStructure, String> {
    let names = [("namespace", namespace), ("relation", relation)];
    let table = catalog
        .rows(TABLE_SQL, &names, 1)
        .await?
        .into_iter()
        .next()
        .ok_or("The table no longer exists, or this account cannot read it.")?;
    let engine_name = text(&table, 0)?;
    if !engine_name.ends_with("MergeTree") {
        return Err("Only MergeTree-family tables can be opened in the table designer.".into());
    }
    let mut columns = Vec::new();
    for row in catalog.rows(COLUMNS_SQL, &names, LIMIT).await? {
        let locked = if flag(&row, 6) || flag(&row, 7) {
            Some("This column is part of the table's sorting or primary key.")
        } else if flag(&row, 8) {
            Some("This column is part of the table's partition key.")
        } else if flag(&row, 9) {
            Some("This column is part of the table's sampling key.")
        } else {
            None
        };
        columns.push(StructureColumn {
            name: text(&row, 0)?,
            data_type: text(&row, 1)?,
            not_null: false,
            default_kind: optional(text(&row, 2)?),
            default_expression: optional(text(&row, 3)?),
            identity: None,
            generated: None,
            collation: None,
            comment: optional(text(&row, 4)?),
            codec: strip_codec(&text(&row, 5)?),
            locked: locked.map(str::to_string),
        });
    }
    let mut indexes = Vec::new();
    for row in catalog.rows(INDEXES_SQL, &names, LIMIT).await? {
        // UInt64 arrives quoted unless the server is told otherwise.
        let granularity = match row.get(3) {
            Some(serde_json::Value::String(value)) => value.parse().ok(),
            Some(value) => value.as_u64().and_then(|value| u32::try_from(value).ok()),
            None => None,
        };
        let name = text(&row, 0)?;
        let expression = text(&row, 1)?;
        let method = text(&row, 2)?;
        indexes.push(StructureIndex {
            definition: format!(
                "INDEX {name} {expression} TYPE {method} GRANULARITY {}",
                granularity.unwrap_or(1)
            ),
            name,
            unique: false,
            method,
            parts: vec![IndexPart::Expression(expression)],
            options: None,
            include: None,
            valid: None,
            predicate: None,
            granularity,
            editable: true,
        });
    }
    Ok(TableStructure {
        engine: Engine::ClickHouse,
        database: namespace.to_string(),
        namespace: namespace.to_string(),
        name: relation.to_string(),
        comment: optional(text(&table, 6)?),
        owned: true,
        columns,
        keys: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        constraints: Vec::new(),
        indexes,
        partition_key: None,
        column_dependencies: None,
        relation_names: None,
        clickhouse: Some(ClickHouseTable {
            engine_name,
            engine_clause: text(&table, 1)?,
            sorting_key: text(&table, 2)?,
            primary_key: text(&table, 3)?,
            partition_key: text(&table, 4)?,
            sampling_key: text(&table, 5)?,
        }),
    })
}

pub async fn column_types(catalog: &ClickHouseCatalog) -> Result<Vec<String>, String> {
    catalog
        .rows(TYPES_SQL, &[], LIMIT)
        .await?
        .iter()
        .map(|row| text(row, 0))
        .collect()
}
