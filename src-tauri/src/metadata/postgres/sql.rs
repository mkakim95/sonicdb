// Every statement is a fixed string. Schema, relation and search text are bound
// as parameters, so no identifier is ever formatted into SQL. Names beginning
// with pg_ are reserved by PostgreSQL for system schemas.
//
// Visibility follows what the role can actually read, which is per column:
// a table granted only some of its columns is still queryable, so a table-wide
// privilege test would hide an object the user can select from. Databases
// follow the same rule with CONNECT: one the role cannot open would be a node
// that only ever answers with a permission error.
// The chosen databases are bound as one array, so narrowing the tree narrows
// the query: `LIMIT` then counts what was chosen rather than cutting the
// server's alphabet short of it. An empty array means every one of them.
pub const DATABASES_SQL: &str = "SELECT d.datname FROM pg_catalog.pg_database d \
WHERE d.datallowconn AND NOT d.datistemplate \
AND pg_catalog.has_database_privilege(d.oid,'CONNECT') \
AND (pg_catalog.cardinality($2::text[]) = 0 OR d.datname = ANY($2::text[])) \
ORDER BY d.datname LIMIT $1";
pub const NAMESPACES_SQL: &str = "SELECT n.nspname FROM pg_catalog.pg_namespace n \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND pg_catalog.has_schema_privilege(n.oid,'USAGE') \
ORDER BY n.nspname LIMIT $1";
pub const RELATIONS_SQL: &str = "SELECT c.relname, c.relkind::text, c.relispartition \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
ORDER BY c.relname LIMIT $2";
pub const COLUMNS_SQL: &str = "SELECT a.attname, \
pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, \
EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid \
AND k.contype = 'p' AND a.attnum = ANY(k.conkey)) \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') \
ORDER BY a.attnum LIMIT $3";
pub const GROUPS_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('p','u')), \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f'), \
(SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
pub(super) const TRIGGER_COUNT_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
pub(super) const CONSTRAINT_COUNT_SQL: &str = "SELECT \
(SELECT count(*) FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('c','x')) \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') LIMIT $3";
pub const SEARCH_SQL: &str = "SELECT namespace, object, field, kind FROM (\
SELECT n.nspname AS namespace, c.relname AS object, NULL::text AS field, \
c.relkind::text AS kind \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
AND c.relname ILIKE $1 ESCAPE '\\' \
UNION ALL \
SELECT n.nspname, c.relname, a.attname, c.relkind::text \
FROM pg_catalog.pg_attribute a \
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND c.relkind IN ('r','p','v','m','f') \
AND a.attnum > 0 AND NOT a.attisdropped \
AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') \
AND a.attname ILIKE $1 ESCAPE '\\'\
) hits ORDER BY namespace, object, field NULLS FIRST LIMIT $2";

/// The first half of `SEARCH_SQL` alone: what Go to Table asks for, where a
/// column named like the term would only crowd the tables out of the cap.
pub const OBJECT_SEARCH_SQL: &str = "SELECT n.nspname, c.relname, NULL::text, c.relkind::text \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%' \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
AND c.relname ILIKE $1 ESCAPE '\\' \
ORDER BY n.nspname, c.relname LIMIT $2";
/// A relation's definition, assembled by the server from its own catalog so
/// types, defaults and constraints read exactly as PostgreSQL prints them. A
/// view is its stored query; a table is its columns, constraints, partition
/// key and the indexes no constraint already owns. Needs PostgreSQL 12 for
/// `attgenerated`.
pub const DDL_SQL: &str = "SELECT CASE WHEN c.relkind IN ('v','m') THEN \
'CREATE ' || CASE WHEN c.relkind = 'm' THEN 'MATERIALIZED ' ELSE '' END || 'VIEW ' \
|| pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) \
|| E' AS\\n' || pg_catalog.pg_get_viewdef(c.oid, true) \
ELSE \
'CREATE ' || CASE WHEN c.relkind = 'f' THEN 'FOREIGN ' ELSE '' END || 'TABLE ' \
|| pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) || E' (\\n' \
|| pg_catalog.array_to_string(ARRAY(\
SELECT '    ' || pg_catalog.quote_ident(a.attname) || ' ' \
|| pg_catalog.format_type(a.atttypid, a.atttypmod) \
|| CASE WHEN a.attidentity = 'a' THEN ' GENERATED ALWAYS AS IDENTITY' \
WHEN a.attidentity = 'd' THEN ' GENERATED BY DEFAULT AS IDENTITY' \
WHEN a.attgenerated = 's' THEN ' GENERATED ALWAYS AS (' || pg_catalog.pg_get_expr(d.adbin, d.adrelid) || ') STORED' \
WHEN d.adbin IS NOT NULL THEN ' DEFAULT ' || pg_catalog.pg_get_expr(d.adbin, d.adrelid) \
ELSE '' END \
|| CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END \
FROM pg_catalog.pg_attribute a \
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
ORDER BY a.attnum) \
|| ARRAY(\
SELECT '    CONSTRAINT ' || pg_catalog.quote_ident(k.conname) || ' ' \
|| pg_catalog.pg_get_constraintdef(k.oid, true) \
FROM pg_catalog.pg_constraint k \
WHERE k.conrelid = c.oid AND k.contype IN ('p','u','f','c','x') \
ORDER BY CASE k.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'f' THEN 2 ELSE 3 END, k.conname), \
E',\\n') || E'\\n)' \
|| CASE WHEN c.relkind = 'p' THEN E'\\nPARTITION BY ' || pg_catalog.pg_get_partkeydef(c.oid) ELSE '' END \
|| COALESCE((SELECT E'\\nSERVER ' || pg_catalog.quote_ident(fs.srvname) \
|| CASE WHEN ft.ftoptions IS NULL THEN '' ELSE E'\\nOPTIONS (' || pg_catalog.array_to_string(ARRAY(\
SELECT pg_catalog.quote_ident(pg_catalog.split_part(o, '=', 1)) || ' ' \
|| pg_catalog.quote_literal(pg_catalog.substr(o, pg_catalog.strpos(o, '=') + 1)) \
FROM pg_catalog.unnest(ft.ftoptions) AS o), ', ') || ')' END \
FROM pg_catalog.pg_foreign_table ft JOIN pg_catalog.pg_foreign_server fs ON fs.oid = ft.ftserver \
WHERE ft.ftrelid = c.oid AND c.relkind = 'f'), '') \
|| ';' \
|| COALESCE((SELECT E'\\n\\n' || pg_catalog.string_agg(pg_catalog.pg_get_indexdef(i.indexrelid) || ';', E'\\n' \
ORDER BY i.indexrelid) \
FROM pg_catalog.pg_index i \
WHERE i.indrelid = c.oid AND NOT EXISTS (\
SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = c.oid)), '') \
END \
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
WHERE n.nspname = $1 AND c.relname = $2 \
AND c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT') \
LIMIT $3";

#[cfg(test)]
mod tests {
    use super::*;

    const STATEMENTS: [&str; 7] = [
        DATABASES_SQL,
        NAMESPACES_SQL,
        RELATIONS_SQL,
        COLUMNS_SQL,
        SEARCH_SQL,
        OBJECT_SEARCH_SQL,
        DDL_SQL,
    ];
    // Held here so a statement that drifts away from the shared predicates
    // fails a test rather than silently widening what the tree exposes.
    const VISIBLE_SCHEMA: &str = "n.nspname NOT IN ('pg_catalog','information_schema') \
AND n.nspname NOT LIKE 'pg\\_%'";
    const BROWSABLE: &str = "c.relkind IN ('r','p','v','m','f') \
AND pg_catalog.has_any_column_privilege(c.oid,'SELECT')";
    const READABLE_COLUMN: &str = "pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')";

    #[test]
    fn statements_are_fixed_text_that_binds_every_variable_part() {
        for sql in STATEMENTS {
            // A format placeholder would mean a name is interpolated somewhere.
            assert!(!sql.contains('{') && !sql.contains('}'), "{sql}");
            assert!(sql.contains("LIMIT $"), "{sql}");
            assert!(sql.contains("pg_catalog."), "{sql}");
            // A table-wide test hides a table whose columns are granted one by
            // one, which the role can still query. Visibility is per column.
            assert!(!sql.contains("has_table_privilege"), "{sql}");
        }
        // The unused composition constants document the shared predicates; keep
        // them identical to what the statements actually contain.
        assert!(SEARCH_SQL.contains(VISIBLE_SCHEMA));
        assert!(SEARCH_SQL.contains(BROWSABLE));
        // Go to Table and the definition expose nothing search would not.
        assert!(OBJECT_SEARCH_SQL.contains(VISIBLE_SCHEMA));
        assert!(OBJECT_SEARCH_SQL.contains(BROWSABLE));
        assert!(DDL_SQL.contains(BROWSABLE));
        assert!(RELATIONS_SQL.contains(BROWSABLE));
        assert!(COLUMNS_SQL.contains(READABLE_COLUMN));
        assert!(SEARCH_SQL.contains(READABLE_COLUMN));
        // Every level that takes an identifier binds it rather than embedding it.
        assert!(RELATIONS_SQL.contains("n.nspname = $1"));
        assert!(COLUMNS_SQL.contains("n.nspname = $1") && COLUMNS_SQL.contains("c.relname = $2"));
        // A bound LIKE pattern still needs its escape character declared.
        assert_eq!(SEARCH_SQL.matches("ILIKE $1 ESCAPE").count(), 2);
        // A database the role cannot open, or cannot connect to at all, would
        // be a node in the tree that only ever answers with an error.
        assert!(DATABASES_SQL.contains("pg_catalog.has_database_privilege(d.oid,'CONNECT')"));
        assert!(DATABASES_SQL.contains("d.datallowconn AND NOT d.datistemplate"));
        // The chosen databases narrow the query rather than its reply, so the
        // cap counts what was chosen; and they are bound, like every other name.
        assert!(
            DATABASES_SQL
                .contains("(pg_catalog.cardinality($2::text[]) = 0 OR d.datname = ANY($2::text[]))")
        );
        assert!(
            DATABASES_SQL.find("AND (pg_catalog.cardinality").unwrap()
                < DATABASES_SQL.find("LIMIT $1").unwrap()
        );
    }
}
