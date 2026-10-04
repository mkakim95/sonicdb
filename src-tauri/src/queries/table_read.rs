use crate::metadata::model::NodeId;
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TableReadRequest {
    pub node_id: String,
    pub filter: String,
    pub order: String,
    pub size: u32,
    // Page offsets are validated below 2^53 and serialize as JSON numbers.
    #[cfg_attr(test, ts(type = "number"))]
    pub offset: u64,
}

#[derive(Clone, Debug)]
pub struct TableRead {
    pub node_id: String,
    pub database: String,
    pub namespace: String,
    pub relation: String,
    pub internal_sql: String,
    pub version_columns: [String; 3],
}

impl TableRead {
    pub fn validate(request: TableReadRequest, visible_sql: &str) -> Result<Self, String> {
        let NodeId::Relation {
            database: Some(database),
            namespace,
            relation,
        } = NodeId::parse(&request.node_id)?
        else {
            return Err("Open Data requires a PostgreSQL relation identifier.".into());
        };
        if ![100, 500, 1000, 5000].contains(&request.size)
            || request.offset > 9_007_199_254_740_991
            || request.filter.len() > 1024 * 1024
            || request.order.len() > 1024 * 1024
            || request.filter.contains('\0')
            || request.order.contains('\0')
        {
            return Err("Invalid Open Data page parameters.".into());
        }
        let from = format!("{}.{}", quote(&namespace), quote(&relation));
        let suffix = format!(
            "{}{} LIMIT {}{}",
            if request.filter.is_empty() {
                String::new()
            } else {
                format!(" WHERE {}", request.filter)
            },
            if request.order.is_empty() {
                String::new()
            } else {
                format!(" ORDER BY {}", request.order)
            },
            request.size,
            if request.offset == 0 {
                String::new()
            } else {
                format!(" OFFSET {}", request.offset)
            },
        );
        if visible_sql != format!("SELECT * FROM {from}{suffix}") {
            return Err("Open Data page does not match the submitted SQL.".into());
        }
        // Projection aliases must not shadow a legitimate user column in an
        // ORDER BY clause. A fresh suffix absent from the submitted SQL keeps
        // those names unambiguous; the positions remain the parsing contract.
        let version_columns = version_columns(visible_sql);
        Ok(Self {
            node_id: request.node_id,
            database,
            namespace,
            relation,
            internal_sql: format!("SELECT *, tableoid::text AS {}, xmin::text AS {}, ctid::text AS {} FROM {from}{suffix}", version_columns[0], version_columns[1], version_columns[2]),
            version_columns,
        })
    }

    /// Keep the submitted projection, comments and table reference intact;
    /// only append the heap version captured by that same SELECT snapshot.
    pub fn from_select(
        sql: &str,
        from: usize,
        database: String,
        namespace: String,
        relation: String,
    ) -> Self {
        let node_id = NodeId::Relation {
            database: Some(database.clone()),
            namespace: namespace.clone(),
            relation: relation.clone(),
        }
        .encode();
        let version_columns = version_columns(sql);
        Self {
            node_id,
            database,
            namespace,
            relation,
            // The newline keeps a preceding line comment from swallowing the
            // appended fields. Preserve the original suffix byte for byte.
            internal_sql: format!(
                "{}\n, tableoid::text AS {}, xmin::text AS {}, ctid::text AS {} {}",
                &sql[..from],
                version_columns[0],
                version_columns[1],
                version_columns[2],
                &sql[from..]
            ),
            version_columns,
        }
    }
}
fn version_columns(sql: &str) -> [String; 3] {
    let lower = sql.to_ascii_lowercase();
    loop {
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let names = [
            format!("__sonicdb_tableoid_{suffix}"),
            format!("__sonicdb_xmin_{suffix}"),
            format!("__sonicdb_ctid_{suffix}"),
        ];
        if names.iter().all(|name| !lower.contains(name)) {
            return names;
        }
    }
}
fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn table_read_preserves_visible_columns_and_order_by_position() {
        let sql = "SELECT * FROM \"public\".\"orders\" WHERE status = 'paid' ORDER BY 1 LIMIT 100 OFFSET 200";
        let read = TableRead::validate(
            TableReadRequest {
                node_id: "t\u{1f}analytics\u{1f}public\u{1f}orders".into(),
                filter: "status = 'paid'".into(),
                order: "1".into(),
                size: 100,
                offset: 200,
            },
            sql,
        )
        .unwrap();
        assert_eq!(read.internal_sql, format!("SELECT *, tableoid::text AS {}, xmin::text AS {}, ctid::text AS {} FROM \"public\".\"orders\" WHERE status = 'paid' ORDER BY 1 LIMIT 100 OFFSET 200", read.version_columns[0], read.version_columns[1], read.version_columns[2]));
    }
    #[test]
    fn table_read_rejects_mismatched_statement_and_non_relation_id() {
        let request = TableReadRequest {
            node_id: "t\u{1f}analytics\u{1f}public\u{1f}orders".into(),
            filter: String::new(),
            order: String::new(),
            size: 100,
            offset: 0,
        };
        assert!(TableRead::validate(
            request.clone(),
            "SELECT * FROM \"public\".\"other\" LIMIT 100"
        )
        .is_err());
        assert!(TableRead::validate(
            TableReadRequest {
                node_id: "d\u{1f}analytics".into(),
                ..request
            },
            "SELECT * FROM \"public\".\"orders\" LIMIT 100"
        )
        .is_err());
    }
    #[test]
    fn table_read_does_not_shadow_user_column_named_like_version_alias() {
        let sql = "SELECT * FROM \"public\".\"orders\" ORDER BY \"__sonicdb_xmin\" LIMIT 100";
        let read = TableRead::validate(
            TableReadRequest {
                node_id: "t\u{1f}analytics\u{1f}public\u{1f}orders".into(),
                filter: String::new(),
                order: "\"__sonicdb_xmin\"".into(),
                size: 100,
                offset: 0,
            },
            sql,
        )
        .unwrap();
        assert!(read.version_columns[1].starts_with("__sonicdb_xmin_"));
        assert!(!sql.contains(&read.version_columns[1]));
        assert!(read
            .internal_sql
            .contains(&format!("xmin::text AS {}", read.version_columns[1])));
    }
}
