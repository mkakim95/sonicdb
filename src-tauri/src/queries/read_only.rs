//! A conservative client-side gate for read-only connections.
use super::sql_scan::{after_ctes, parenthesis_closures, scan, Token};
use crate::connections::model::Engine;

pub(super) const REFUSAL: &str =
    "This connection is read-only. SQL writes and session-setting changes are disabled.";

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
    if tokens.iter().any(|token| {
        matches!(token, Token::Word(word) | Token::Identifier(word)
            if word.eq_ignore_ascii_case("set_config"))
    }) {
        return false;
    }
    if *engine == Engine::Redshift {
        return allows_redshift_sql(&tokens);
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

fn allows_redshift_sql(tokens: &[Token<'_>]) -> bool {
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
            if !script && !query_required && !starts_redshift_query(tokens, &top, first) {
                continue;
            }
            if !redshift_statement_is_read_only(tokens, &top, !script, &mut required_queries) {
                return false;
            }
            saw_statement |= script;
        }
    }
    saw_statement
}

fn starts_redshift_query(tokens: &[Token<'_>], top: &[usize], first: usize) -> bool {
    tokens[first].is_word("SELECT")
        || tokens[first].is_word("WITH")
        || (matches!(tokens[first], Token::Symbol(b'('))
            && top.get(1).is_some_and(|&i| {
                ["UNION", "INTERSECT", "EXCEPT", "MINUS"]
                    .iter()
                    .any(|word| tokens[i].is_word(word))
            }))
}

fn redshift_statement_is_read_only(
    tokens: &[Token<'_>],
    mut top: &[usize],
    mut query_only: bool,
    required_queries: &mut [bool],
) -> bool {
    if !query_only && tokens[top[0]].is_word("EXPLAIN") {
        // Redshift accepts EXPLAIN [VERBOSE] query. Apply the same policy to
        // the query, without accepting PostgreSQL's execution options.
        top = &top[1..];
        if top.first().is_some_and(|i| tokens[*i].is_word("VERBOSE")) {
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
