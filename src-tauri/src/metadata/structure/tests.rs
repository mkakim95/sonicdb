use super::postgres::{
    foreign_keys_sql, indexes_sql, keys_sql, CHECKS_SQL, COLUMNS_SQL, CONSTRAINTS_SQL,
    FOREIGN_KEYS_SQL, FOREIGN_KEYS_SQL_BEFORE_15, INDEXES_SQL, INDEXES_SQL_BEFORE_15, KEYS_SQL,
    KEYS_SQL_BEFORE_15, TABLE_SQL,
};
use super::{ForeignKeyAction, IndexPart};

#[test]
fn catalog_columns_from_postgresql_15_are_read_only_from_15() {
    assert_eq!(keys_sql(150000), KEYS_SQL);
    assert_eq!(keys_sql(149999), KEYS_SQL_BEFORE_15);
    assert_eq!(foreign_keys_sql(160004), FOREIGN_KEYS_SQL);
    assert_eq!(foreign_keys_sql(120000), FOREIGN_KEYS_SQL_BEFORE_15);
    assert_eq!(indexes_sql(150000), INDEXES_SQL);
    assert_eq!(indexes_sql(140010), INDEXES_SQL_BEFORE_15);
    for old in [KEYS_SQL_BEFORE_15, INDEXES_SQL_BEFORE_15] {
        assert!(!old.contains("indnullsnotdistinct"));
    }
    assert!(!FOREIGN_KEYS_SQL_BEFORE_15.contains("confdelsetcols"));
    assert!(KEYS_SQL.contains("indnullsnotdistinct"));
    assert!(FOREIGN_KEYS_SQL.contains("confdelsetcols"));
}

#[test]
fn every_statement_binds_its_variable_parts() {
    for sql in [
        TABLE_SQL,
        COLUMNS_SQL,
        KEYS_SQL,
        FOREIGN_KEYS_SQL,
        CHECKS_SQL,
        CONSTRAINTS_SQL,
        INDEXES_SQL,
    ] {
        assert!(sql.contains("$1"), "{sql}");
        assert!(!sql.contains('{') && !sql.contains("format!"), "{sql}");
    }
    assert!(TABLE_SQL.contains("$2"));
}

#[test]
fn foreign_key_actions_follow_pg_constraint_codes() {
    let read = |code| ForeignKeyAction::from_postgres(code).unwrap();
    assert_eq!(read("a"), ForeignKeyAction::NoAction);
    assert_eq!(read("r"), ForeignKeyAction::Restrict);
    assert_eq!(read("c"), ForeignKeyAction::Cascade);
    assert_eq!(read("n"), ForeignKeyAction::SetNull);
    assert_eq!(read("d"), ForeignKeyAction::SetDefault);
    assert!(ForeignKeyAction::from_postgres("x").is_err());
}

#[test]
fn an_index_part_is_a_column_or_an_expression_on_the_wire() {
    assert_eq!(
        serde_json::to_string(&IndexPart::Column("Status".into())).unwrap(),
        r#"{"column":"Status"}"#
    );
    assert_eq!(
        serde_json::to_string(&IndexPart::Expression("lower(\"Status\")".into())).unwrap(),
        r#"{"expression":"lower(\"Status\")"}"#
    );
}

#[test]
fn clickhouse_codecs_are_kept_without_their_wrapper() {
    use super::clickhouse::strip_codec;
    assert_eq!(strip_codec("CODEC(ZSTD(3))").as_deref(), Some("ZSTD(3)"));
    assert_eq!(
        strip_codec("CODEC(Delta(4), LZ4)").as_deref(),
        Some("Delta(4), LZ4")
    );
    assert_eq!(strip_codec(""), None);
}

#[test]
fn clickhouse_statements_bind_their_names() {
    use super::clickhouse::{COLUMNS_SQL, INDEXES_SQL, TABLE_SQL, TYPES_SQL};
    for sql in [TABLE_SQL, COLUMNS_SQL, INDEXES_SQL] {
        assert!(
            sql.contains("{namespace:String}") && sql.contains("{relation:String}"),
            "{sql}"
        );
        assert!(sql.ends_with("FORMAT JSONCompactEachRow"), "{sql}");
    }
    assert!(TYPES_SQL.contains("alias_to = ''"));
}

#[test]
fn index_catalog_query_uses_rows_from_for_qualified_unnest_functions() {
    for sql in [INDEXES_SQL, INDEXES_SQL_BEFORE_15] {
        // A schema-qualified two-argument unnest is not PostgreSQL's special
        // multi-array syntax. ROWS FROM keeps each qualified call unary.
        assert!(!sql.contains("pg_catalog.unnest(i.indcollation::oid[],"));
        assert!(sql.contains("ROWS FROM"));
    }
}
