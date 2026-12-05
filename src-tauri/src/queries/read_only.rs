//! A conservative client-side gate for read-only connections.
use super::sql_scan::{after_ctes, parenthesis_closures, scan, scan_with_string_mode, Token};
use crate::connections::model::Engine;

pub(super) const REFUSAL: &str =
    "This connection is read-only. SQL writes and session-setting changes are disabled.";

const FORBIDDEN_FUNCTIONS: &[&str] = &[
    "set_config",
    "query_to_xml",
    "query_to_xml_and_xmlschema",
    "table_to_xml",
    "table_to_xml_and_xmlschema",
    "cursor_to_xml",
    "cursor_to_xmlschema",
    "database_to_xml",
    "database_to_xml_and_xmlschema",
    "schema_to_xml",
    "schema_to_xml_and_xmlschema",
    "dblink",
    "dblink_exec",
];

pub(super) fn allows_sql(sql: &str) -> bool {
    allows_sql_for_engine(sql, &Engine::PostgreSql)
}

pub(super) fn allows_sql_for_engine(sql: &str, engine: &Engine) -> bool {
    let single = sql.trim().trim_end_matches(';').trim().to_ascii_uppercase();
    if matches!(
        single.as_str(),
        "BEGIN" | "COMMIT" | "ROLLBACK" | "BEGIN READ ONLY"
    ) {
        return true;
    }
    let Ok(tokens) = scan(sql, engine) else {
        return false;
    };
    if !allows_tokens(&tokens, engine) {
        return false;
    }
    // PostgreSQL permits standard_conforming_strings = off per session or role.
    // Refuse if the legacy-string interpretation parses as a disallowed query.
    if *engine == Engine::PostgreSql && sql.contains('\\') {
        if let Ok(legacy) = scan_with_string_mode(sql, engine, true) {
            if !allows_tokens(&legacy, engine) {
                return false;
            }
        }
    }
    true
}

/// Function name prefixes that leave state on the session after the statement
/// ends: advisory locks held until disconnect, and sequence values that
/// `currval`/`lastval` read back. A reconnect would silently lose them.
const SESSION_STATE_FUNCTIONS: &[&str] = &[
    "pg_advisory_lock",
    "pg_advisory_lock_shared",
    "pg_try_advisory_lock",
    "pg_try_advisory_lock_shared",
    "nextval",
    "setval",
    "dblink_connect",
    "dblink_open",
];

/// Whether a submission leaves nothing on its session that a fresh connection
/// would lack: no transaction, setting, temporary object, current database or
/// session lock. Built on the read-only gate, which already refuses writes,
/// `SET`, `set_config` and `SELECT INTO`, then narrowed further. Anything this
/// cannot prove is treated as state.
pub(super) fn leaves_session_clean(sql: &str, engine: &Engine) -> bool {
    let single = sql.trim().trim_end_matches(';').trim().to_ascii_uppercase();
    if single.starts_with("BEGIN") || single == "COMMIT" || single == "ROLLBACK" {
        return false;
    }
    if !allows_sql_for_engine(sql, engine) {
        return false;
    }
    let Ok(tokens) = scan(sql, engine) else {
        return false;
    };
    !tokens.iter().any(|token| match token {
        Token::Word(word) | Token::Identifier(word) => {
            // `INTO` covers `SELECT INTO` and ClickHouse `INTO OUTFILE`,
            // whichever engine's gate let it through.
            word.eq_ignore_ascii_case("USE")
                || word.eq_ignore_ascii_case("INTO")
                || SESSION_STATE_FUNCTIONS
                    .iter()
                    .any(|name| word.eq_ignore_ascii_case(name))
        }
        _ => false,
    })
}

fn allows_tokens(tokens: &[Token<'_>], engine: &Engine) -> bool {
    if tokens.iter().any(|token| {
        matches!(token, Token::Word(word) | Token::Identifier(word)
            if FORBIDDEN_FUNCTIONS.iter().any(|name| word.eq_ignore_ascii_case(name)))
    }) {
        return false;
    }
    // Reject Unicode-escaped identifiers (U&"...") on PostgreSQL-wire engines so
    // an escaped spelling cannot disguise a blocked function such as set_config.
    if engine.is_postgres_wire()
        && tokens.windows(3).any(|window| {
            window[0].is_word("U")
                && matches!(window[1], Token::Symbol(b'&'))
                && matches!(window[2], Token::Identifier(_))
        })
    {
        return false;
    }
    if engine.is_postgres_wire() {
        return allows_postgres_wire_sql(tokens, *engine == Engine::PostgreSql);
    }
    let mut first = true;
    let mut saw_statement = false;
    let mut explain = false;
    for token in tokens {
        match token {
            Token::Symbol(b';') => {
                first = true;
                explain = false;
            }
            Token::Word(word) => {
                let word = word.to_ascii_uppercase();
                if first {
                    if !matches!(
                        word.as_str(),
                        "SELECT"
                            | "WITH"
                            | "VALUES"
                            | "TABLE"
                            | "SHOW"
                            | "DESCRIBE"
                            | "DESC"
                            | "EXISTS"
                            | "EXPLAIN"
                            | "USE"
                    ) {
                        return false;
                    }
                    explain = word == "EXPLAIN";
                    first = false;
                    saw_statement = true;
                } else if explain && matches!(word.as_str(), "ANALYZE" | "ANALYSE") {
                    return false;
                }
            }
            _ if first => return false,
            _ => (),
        }
    }
    saw_statement
}

fn allows_postgres_wire_sql(tokens: &[Token<'_>], allow_pg_explain: bool) -> bool {
    let Ok(closes) = parenthesis_closures(tokens) else {
        return false;
    };
    let mut pending = vec![(0, tokens.len())];
    let mut required_queries = vec![false; tokens.len()];
    let mut top = Vec::new();
    let mut saw_statement = false;
    while let Some((start, end)) = pending.pop() {
        let script = start == 0;
        let query_required = !script && required_queries[start - 1];
        if query_required && start == end {
            return false;
        }

        let mut i = start;
        while i < end {
            top.clear();
            while i < end && !matches!(tokens[i], Token::Symbol(b';')) {
                top.push(i);
                if matches!(tokens[i], Token::Symbol(b'(')) {
                    pending.push((i + 1, closes[i]));
                    i = closes[i];
                }
                i += 1;
            }
            if i < end && !script {
                return false;
            }
            i += 1;

            let Some(&first) = top.first() else {
                continue;
            };
            // Ordinary expression parentheses can begin with a column named
            // UPDATE or DROP. SELECT and WITH introduce subqueries instead.
            if !script && !query_required && !starts_wire_query(tokens, &top, first) {
                continue;
            }
            if !wire_statement_is_read_only(
                tokens,
                &closes,
                &top,
                !script,
                allow_pg_explain,
                &mut required_queries,
            ) {
                return false;
            }
            saw_statement |= script;
        }
    }
    saw_statement
}

fn starts_wire_query(tokens: &[Token<'_>], top: &[usize], first: usize) -> bool {
    tokens[first].is_word("SELECT")
        || tokens[first].is_word("WITH")
        || (matches!(tokens[first], Token::Symbol(b'('))
            && top.get(1).is_some_and(|&i| {
                ["UNION", "INTERSECT", "EXCEPT", "MINUS"]
                    .iter()
                    .any(|word| tokens[i].is_word(word))
            }))
}

fn wire_statement_is_read_only(
    tokens: &[Token<'_>],
    closes: &[usize],
    mut top: &[usize],
    mut query_only: bool,
    allow_pg_explain: bool,
    required_queries: &mut [bool],
) -> bool {
    if !query_only && tokens[top[0]].is_word("EXPLAIN") {
        top = &top[1..];
        if allow_pg_explain
            && top
                .first()
                .is_some_and(|&i| matches!(tokens[i], Token::Symbol(b'(')))
        {
            let open = top[0];
            let close = closes[open];
            if tokens[open + 1..close]
                .split(|t| matches!(t, Token::Symbol(b',')))
                .any(super::sql_scan::analyze_option)
            {
                return false;
            }
            top = &top[1..];
        } else if top.first().is_some_and(|i| tokens[*i].is_word("VERBOSE")) {
            top = &top[1..];
        }
        query_only = true;
    }
    let Some(&first) = top.first() else {
        return false;
    };
    if tokens[first].is_word("WITH") {
        let Some(command) = after_ctes(tokens, top, first, |open| required_queries[open] = true)
        else {
            return false;
        };
        top = &top[top.partition_point(|&i| i < command)..];
        query_only = true;
    }
    let command = tokens[top[0]];
    let parenthesized = matches!(command, Token::Symbol(b'('));
    if parenthesized {
        required_queries[top[0]] = true;
    }
    if parenthesized || command.is_word("SELECT") {
        // INTO is reserved in Redshift. An unquoted occurrence is actionable
        // at this depth unless used as an explicit alias or a qualified name.
        return !top.windows(2).enumerate().any(|(i, pair)| {
            if !tokens[pair[1]].is_word("INTO") {
                return false;
            }
            let previous = tokens[pair[0]];
            let before_previous = i.checked_sub(1).map(|i| tokens[top[i]]);
            let alias =
                previous.is_word("AS") && !matches!(before_previous, Some(Token::Symbol(b'.')));
            let qualified = matches!(previous, Token::Symbol(b'.'))
                && matches!(
                    before_previous,
                    Some(Token::Word(_) | Token::Identifier(_) | Token::Symbol(b'('))
                );
            !alias && !qualified
        });
    }
    ["VALUES", "TABLE"].iter().any(|word| command.is_word(word))
        || (!query_only
            && ["SHOW", "DESCRIBE", "DESC", "EXISTS", "USE"]
                .iter()
                .any(|word| command.is_word(word)))
}

#[cfg(test)]
#[test]
fn redshift_read_only_allows_keyword_identifiers() {
    for sql in [
        "SELECT status AS update, drop FROM activity OFFSET 1",
        "SELECT coalesce(update, 0), (drop), activity.delete FROM activity",
        "WITH update (delete) AS (SELECT 1) SELECT delete AS merge FROM update",
        "EXPLAIN VERBOSE SELECT status AS update FROM activity",
        "SELECT 'INTO' AS \"DELETE\", \"into\" FROM activity",
        "SELECT event.into, status AS into FROM activity",
    ] {
        assert!(allows_sql_for_engine(sql, &Engine::Redshift), "{sql}");
    }
}

#[cfg(test)]
#[test]
fn redshift_read_only_refuses_writes_at_command_boundaries() {
    for sql in [
        "SELECT * INTO new_table FROM old_table",
        "WITH selected AS (SELECT 1) SELECT * INTO TEMP TABLE new_table FROM selected OFFSET 1",
        "SELECT * FROM (SELECT * INTO new_table FROM old_table) selected",
        "SELECT 1 INTO new_table",
        "SELECT 1. INTO new_table",
        "SELECT activity.as INTO new_table FROM activity",
        "SELECT 1 AS into INTO new_table",
        "(SELECT 1) UNION SELECT 2 INTO new_table",
        "SELECT * FROM ((SELECT 1) UNION SELECT 2 INTO new_table) selected",
        "WITH selected AS (SELECT 1) DELETE FROM old_table WHERE id IN (SELECT * FROM selected)",
        "WITH selected AS (DELETE FROM old_table RETURNING *) SELECT * FROM selected",
        "SELECT 1; /* second statement */ UPDATE old_table SET id = 2",
        "SELECT 1; EXPLAIN VERBOSE WITH selected AS (SELECT 1) UPDATE old_table SET id = 2",
        "EXPLAIN VERBOSE SELECT 1 INTO new_table",
        "EXPLAIN ANALYZE SELECT 1",
        "EXPLAIN (ANALYZE) SELECT 1",
        "EXPLAIN VACUUM old_table",
        "WITH selected AS (SELECT 1) UNLOAD ('SELECT 1') TO 's3://bucket/'",
        "SELECT 1; SET search_path TO public",
        "WITH selected AS (SELECT 1) SET search_path TO public",
        "SELECT pg_catalog.\"set_config\"('search_path', 'public', false)",
    ] {
        assert!(!allows_sql_for_engine(sql, &Engine::Redshift), "{sql}");
    }
}

#[cfg(test)]
#[test]
fn postgres_read_only_blocks_unicode_escapes_dynamic_sql_cte_writes_and_legacy_strings() {
    for sql in [
        "SELECT U&\"set_\\0063onfig\"('default_transaction_read_only', 'off', false)",
        "SELECT query_to_xml('DELETE FROM users', true, true, '')",
        "SELECT pg_catalog.query_to_xml_and_xmlschema('DELETE FROM users', true, true, '')",
        "SELECT dblink_exec('dbname=app', 'DELETE FROM users')",
        "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
        "SELECT * INTO new_table FROM users",
        "SELECT '\\'; DROP TABLE users; --'",
        "EXPLAIN (ANALYZE true) SELECT 1",
    ] {
        assert!(!allows_sql_for_engine(sql, &Engine::PostgreSql), "{sql}");
    }
    for sql in [
        "SELECT 1",
        "EXPLAIN (COSTS false) SELECT 1",
        "WITH a AS (SELECT 1) SELECT * FROM a",
    ] {
        assert!(allows_sql_for_engine(sql, &Engine::PostgreSql), "{sql}");
    }
}

#[test]
fn only_state_free_reads_keep_a_session_clean() {
    for engine in [Engine::PostgreSql, Engine::Redshift, Engine::ClickHouse] {
        for sql in [
            "SELECT 1",
            "select * from orders where id = 7;",
            "WITH x AS (SELECT 1) SELECT * FROM x",
        ] {
            assert!(leaves_session_clean(sql, &engine), "{sql} on {engine:?}");
        }
        for sql in [
            "BEGIN",
            "BEGIN READ ONLY",
            "COMMIT",
            "SET search_path TO app",
            "CREATE TEMP TABLE t (id int)",
            "SELECT 1 INTO TEMP t",
            "UPDATE orders SET paid = true",
            "SELECT set_config('search_path', 'app', false)",
            "SELECT pg_advisory_lock(42)",
            "SELECT nextval('orders_id_seq')",
            "USE analytics",
            "SELECT 1; SET x = 1",
        ] {
            assert!(!leaves_session_clean(sql, &engine), "{sql} on {engine:?}");
        }
    }
}
