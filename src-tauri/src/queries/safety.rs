use super::sql_scan::{scan, scan_with_string_mode, Token};
use crate::connections::model::Engine;
use serde::Serialize;

pub(super) const REFUSAL: &str =
    "Dangerous SQL requires confirmation. Run the query again and confirm it.";
const SCAN_ERROR: &str =
    "Could not check query safety. Check for unclosed quotes, comments or parentheses.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum Warning {
    DeleteWithoutWhere,
    UpdateWithoutWhere,
    Drop,
    Truncate,
    AlterDrop,
}

pub(super) fn warnings(sql: &str, engine: &Engine) -> Result<Vec<Warning>, String> {
    if sql.len() > 1024 * 1024 || sql.contains('\0') {
        return Err("SQL must be at most 1 MiB, without NUL characters.".into());
    }
    let standard = scan(sql, engine)
        .map_err(|_| SCAN_ERROR.to_string())
        .and_then(|tokens| inspect_tokens(&tokens, engine));
    // PostgreSQL permits changing standard_conforming_strings per session.
    // Checking both interpretations keeps a literal WHERE from hiding a write
    // regardless of that setting; malformed interpretations cannot execute.
    if *engine != Engine::PostgreSql || !sql.contains('\\') {
        return standard;
    }
    let legacy = scan_with_string_mode(sql, engine, true)
        .map_err(|_| SCAN_ERROR.to_string())
        .and_then(|tokens| inspect_tokens(&tokens, engine));
    match (standard, legacy) {
        (Ok(mut reasons), Ok(other)) => {
            for reason in other {
                if !reasons.contains(&reason) {
                    reasons.push(reason);
                }
            }
            Ok(reasons)
        }
        (Ok(reasons), Err(_)) | (Err(_), Ok(reasons)) => Ok(reasons),
        (Err(error), Err(_)) => Err(error),
    }
}

fn inspect_tokens(tokens: &[Token<'_>], engine: &Engine) -> Result<Vec<Warning>, String> {
    // Match once, then visit each scope once. Deeply nested SQL neither uses
    // the Rust call stack nor rescans all of its ancestors.
    let mut closes = vec![0; tokens.len()];
    let mut opens = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        match token {
            Token::Symbol(b'(') => opens.push(i),
            Token::Symbol(b')') => closes[opens.pop().ok_or(SCAN_ERROR)?] = i,
            _ => (),
        }
    }
    if !opens.is_empty() {
        return Err(SCAN_ERROR.into());
    }
    let mut warnings = Vec::new();
    let mut pending = vec![(0, tokens.len())];
    while let Some((start, end)) = pending.pop() {
        let mut i = start;
        while i < end {
            let mut top = Vec::new();
            let mut children = Vec::new();
            while i < end && !matches!(tokens[i], Token::Symbol(b';')) {
                top.push(i);
                if matches!(tokens[i], Token::Symbol(b'(')) {
                    children.push((i + 1, closes[i]));
                    i = closes[i];
                }
                i += 1;
            }
            i += 1;
            let Some(mut command) = top.first().copied() else {
                continue;
            };
            if tokens[command].is_word("EXPLAIN") {
                if *engine != Engine::PostgreSql {
                    continue;
                }
                let Some(inner) = top
                    .iter()
                    .copied()
                    .skip(1)
                    .find(|index| is_command(&tokens[*index]))
                else {
                    continue;
                };
                let executes = (command + 1..inner).any(|index| {
                    (tokens[index].is_word("ANALYZE") || tokens[index].is_word("ANALYSE"))
                        && !tokens.get(index + 1).is_some_and(disabled_option)
                });
                if !executes {
                    continue;
                }
                command = inner;
            }
            if tokens[command].is_word("WITH") {
                if let Some(inner) = after_ctes(tokens, &top, command) {
                    command = inner;
                }
            }
            let has_where = top
                .iter()
                .copied()
                .filter(|index| *index > command)
                .take_while(|index| !tokens[*index].is_word("RETURNING"))
                .any(|index| tokens[index].is_word("WHERE"));
            let command_at = top.iter().position(|index| *index == command).unwrap();
            let next = top.get(command_at + 1).map(|index| &tokens[*index]);
            let update_target = matches!(next, Some(Token::Word(_) | Token::Identifier(_)));
            let has_set = top
                .iter()
                .skip(command_at + 2)
                .any(|index| tokens[*index].is_word("SET"));
            let reason = if tokens[command].is_word("DELETE")
                && next.is_some_and(|token| token.is_word("FROM"))
                && !has_where
            {
                Some(Warning::DeleteWithoutWhere)
            } else if tokens[command].is_word("UPDATE") && update_target && has_set && !has_where {
                Some(Warning::UpdateWithoutWhere)
            } else if start == 0
                && tokens[command].is_word("ALTER")
                && alter_drops_data(tokens, &top[command_at..])
            {
                Some(Warning::AlterDrop)
            } else if start == 0 && tokens[command].is_word("DROP") {
                Some(Warning::Drop)
            } else if start == 0 && tokens[command].is_word("TRUNCATE") {
                Some(Warning::Truncate)
            } else {
                None
            };
            if let Some(reason) = reason {
                if !warnings.contains(&reason) {
                    warnings.push(reason);
                }
            }
            pending.extend(children.into_iter().rev());
        }
    }
    Ok(warnings)
}

/// A CTE name can itself be an unreserved keyword (e.g. `insert`). Walk the
/// definitions, including SEARCH/CYCLE column names, before reading the verb.
fn after_ctes(tokens: &[Token<'_>], top: &[usize], with: usize) -> Option<usize> {
    let mut i = top.iter().position(|index| *index == with)? + 1;
    let word = |i: usize, value: &str| {
        top.get(i)
            .is_some_and(|index| tokens[*index].is_word(value))
    };
    let symbol = |i: usize, value: u8| {
        top.get(i)
            .is_some_and(|index| matches!(tokens[*index], Token::Symbol(c) if c == value))
    };
    if word(i, "RECURSIVE") {
        i += 1;
    }
    loop {
        i += 1; // CTE name, quoted or not.
        if symbol(i, b'(') {
            i += 1;
        } // Optional column list.
        if !word(i, "AS") {
            return None;
        }
        i += 1;
        if word(i, "NOT") {
            i += 1;
        }
        if word(i, "MATERIALIZED") {
            i += 1;
        }
        if !symbol(i, b'(') {
            return None;
        }
        i += 1; // Body, whose own scope is inspected separately.
        if word(i, "SEARCH") {
            i += 4; // SEARCH DEPTH/BREADTH FIRST BY
            i += 1; // First column, which may also be a keyword.
            while symbol(i, b',') {
                i += 2;
            }
            if !word(i, "SET") {
                return None;
            }
            i += 2; // SET sequence_column
        }
        if word(i, "CYCLE") {
            i += 2; // CYCLE first_column
            while symbol(i, b',') {
                i += 2;
            }
            if !word(i, "SET") {
                return None;
            }
            i += 2; // SET mark_column
            if word(i, "TO") {
                while i < top.len() && !word(i, "USING") {
                    i += 1;
                }
            }
            if !word(i, "USING") {
                return None;
            }
            i += 2; // USING path_column
        }
        if !symbol(i, b',') {
            return top.get(i).copied();
        }
        i += 1;
    }
}

/// `ALTER TABLE … DROP [COLUMN] x` deletes a column's data, and ClickHouse's
/// `DROP PARTITION` and `DROP PART` delete rows. Dropping a constraint, an
/// index, a projection or statistics deletes no data. Actions are separated
/// by top-level commas, and each starts with its verb.
fn alter_drops_data(tokens: &[Token<'_>], statement: &[usize]) -> bool {
    let token = |i: usize| statement.get(i).map(|index| &tokens[*index]);
    let word = |i: usize, expected: &str| token(i).is_some_and(|t| t.is_word(expected));
    if !word(0, "ALTER") || !word(1, "TABLE") {
        return false;
    }
    let mut i = 2;
    if word(i, "IF") && word(i + 1, "EXISTS") {
        i += 2;
    }
    if word(i, "ONLY") {
        i += 1;
    }
    i += 1; // The table's name.
    if matches!(token(i), Some(Token::Symbol(b'.'))) {
        i += 2;
    }
    if matches!(token(i), Some(Token::Symbol(b'*'))) {
        i += 1;
    }
    if word(i, "ON") && word(i + 1, "CLUSTER") {
        i += 3;
    }
    let mut action_start = true;
    while let Some(current) = token(i) {
        if action_start && current.is_word("DROP") {
            let keeps_data = [
                "CONSTRAINT",
                "INDEX",
                "PROJECTION",
                "STATISTICS",
                "STATISTIC",
            ]
            .iter()
            .any(|verb| word(i + 1, verb));
            if !keeps_data {
                return true;
            }
        }
        action_start = matches!(current, Token::Symbol(b','));
        i += 1;
    }
    false
}

fn is_command(token: &Token<'_>) -> bool {
    [
        "WITH", "SELECT", "INSERT", "DELETE", "UPDATE", "VALUES", "TABLE", "MERGE", "EXECUTE",
    ]
    .iter()
    .any(|word| token.is_word(word))
}

fn disabled_option(token: &Token<'_>) -> bool {
    match token {
        Token::Word(value) | Token::Value(value) => ["false", "off", "no", "0"]
            .iter()
            .any(|v| value.eq_ignore_ascii_case(v)),
        Token::Symbol(b'0') => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn alter_table_dropping_a_column_or_partition_needs_confirmation() {
        let pg = |sql| warnings(sql, &Engine::PostgreSql).unwrap();
        let ch = |sql| warnings(sql, &Engine::ClickHouse).unwrap();
        for sql in [
            "ALTER TABLE t DROP COLUMN c",
            "alter table if exists only \"s\".\"t\" drop \"c\"",
            "ALTER TABLE t ADD COLUMN a int, DROP COLUMN IF EXISTS b",
            "ALTER TABLE s.t * DROP c",
        ] {
            assert_eq!(pg(sql), [Warning::AlterDrop], "{sql}");
        }
        for sql in [
            "ALTER TABLE t ALTER COLUMN c DROP DEFAULT",
            "ALTER TABLE t ALTER COLUMN c DROP NOT NULL, DROP CONSTRAINT k",
            "ALTER TABLE t ADD CONSTRAINT k CHECK (a > 0)",
            "ALTER INDEX i RENAME TO j",
            "ALTER TYPE e DROP ATTRIBUTE a",
        ] {
            assert!(pg(sql).is_empty(), "{sql}");
        }
        assert_eq!(
            ch("ALTER TABLE db.t ON CLUSTER main DROP COLUMN x"),
            [Warning::AlterDrop]
        );
        assert_eq!(
            ch("ALTER TABLE t DROP PARTITION 202401"),
            [Warning::AlterDrop]
        );
        assert!(ch("ALTER TABLE t DROP INDEX i, DROP PROJECTION p").is_empty());
        assert_eq!(
            pg("ALTER TABLE t DROP COLUMN c; DROP TABLE u"),
            [Warning::AlterDrop, Warning::Drop]
        );
    }
    use super::*;

    #[test]
    fn dangerous_sql_requires_confirmation() {
        for (sql, expected) in [
            ("DELETE FROM users", Warning::DeleteWithoutWhere),
            (
                "update users set active = false",
                Warning::UpdateWithoutWhere,
            ),
            (
                "/* leading */ DROP TABLE IF EXISTS users CASCADE",
                Warning::Drop,
            ),
            ("TRUNCATE TABLE users RESTART IDENTITY", Warning::Truncate),
            ("SELECT 1; DELETE FROM users", Warning::DeleteWithoutWhere),
            (
                "DELETE FROM users /* WHERE id = 1 */",
                Warning::DeleteWithoutWhere,
            ),
            (
                "UPDATE users SET name = 'WHERE'",
                Warning::UpdateWithoutWhere,
            ),
            (
                "UPDATE users SET \"where\" = true",
                Warning::UpdateWithoutWhere,
            ),
            (
                "UPDATE users SET name = $$WHERE$$",
                Warning::UpdateWithoutWhere,
            ),
            (
                "DELETE FROM users USING (SELECT id FROM other WHERE id = 1) x",
                Warning::DeleteWithoutWhere,
            ),
            (
                "UPDATE users SET name = (SELECT name FROM other WHERE id = 1)",
                Warning::UpdateWithoutWhere,
            ),
            (
                "WITH x AS (SELECT 1 WHERE true) DELETE FROM users",
                Warning::DeleteWithoutWhere,
            ),
            (
                "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x WHERE id = 1",
                Warning::DeleteWithoutWhere,
            ),
            (
                "WITH x AS (UPDATE users SET active = false RETURNING *) SELECT * FROM x",
                Warning::UpdateWithoutWhere,
            ),
            (
                "DELETE FROM users RETURNING (SELECT id FROM other WHERE id = 1)",
                Warning::DeleteWithoutWhere,
            ),
            (
                "EXPLAIN ANALYZE DELETE FROM users",
                Warning::DeleteWithoutWhere,
            ),
            (
                "EXPLAIN (ANALYZE true, BUFFERS) UPDATE users SET active = false",
                Warning::UpdateWithoutWhere,
            ),
            (
                "EXPLAIN (ANALYZE) WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x",
                Warning::DeleteWithoutWhere,
            ),
            (
                "SELECT E'escaped\\\'; DROP fake'; DELETE FROM users",
                Warning::DeleteWithoutWhere,
            ),
            ("SELECT 'backslash\\'; DROP TABLE users", Warning::Drop),
        ] {
            assert_eq!(
                warnings(sql, &Engine::PostgreSql).unwrap(),
                vec![expected],
                "{sql}"
            );
        }
    }

    #[test]
    fn safe_sql_does_not_prompt_for_words_in_values_or_nested_predicates() {
        for sql in [
            "SELECT 1", "DELETE FROM users WHERE id = 1",
            "UPDATE users SET name = 'x' WHERE id IN (SELECT id FROM other)",
            "SELECT 'DROP TABLE users; DELETE FROM users'",
            "SELECT \"drop\", \"delete\", \"where\" FROM users",
            "-- TRUNCATE users\n SELECT 1 /* DROP /* DELETE */ UPDATE */",
            "SELECT $tag$ DROP TABLE users; $tag$",
            "SELECT E'escaped\\\'; DELETE FROM users'",
            "WITH x AS (DELETE FROM users WHERE id = 1 RETURNING *) SELECT * FROM x",
            "WITH x AS (SELECT 1) UPDATE users SET name = 'WHERE' WHERE id = 1",
            "INSERT INTO users VALUES (1) ON CONFLICT (id) DO UPDATE SET name = 'x'",
            "SELECT * FROM users FOR UPDATE",
            "EXPLAIN DELETE FROM users",
            "EXPLAIN (ANALYZE false, BUFFERS) DELETE FROM users",
            "EXPLAIN (ANALYZE off) WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x",
            "CREATE FUNCTION f() RETURNS void AS $$ BEGIN DELETE FROM users; END $$ LANGUAGE plpgsql",
        ] {
            assert!(warnings(sql, &Engine::PostgreSql).unwrap().is_empty(), "{sql}");
        }
    }

    #[test]
    fn checks_every_statement_and_deduplicates_reasons() {
        assert_eq!(
            warnings(
                "DELETE FROM a; UPDATE b SET x = 1; DROP TABLE c; TRUNCATE d; DROP VIEW e",
                &Engine::PostgreSql
            )
            .unwrap(),
            vec![
                Warning::DeleteWithoutWhere,
                Warning::UpdateWithoutWhere,
                Warning::Drop,
                Warning::Truncate
            ]
        );
    }

    #[test]
    fn clickhouse_escaping_does_not_hide_a_later_statement() {
        assert_eq!(
            warnings(
                "SELECT 'it\\'s WHERE'; TRUNCATE TABLE users",
                &Engine::ClickHouse
            )
            .unwrap(),
            vec![Warning::Truncate]
        );
        assert_eq!(
            warnings("UPDATE users SET `where` = 'x'", &Engine::ClickHouse).unwrap(),
            vec![Warning::UpdateWithoutWhere]
        );
        for sql in [
            "SELECT 'DROP\\' DELETE'",
            "ALTER TABLE users DELETE WHERE id = 1",
            "EXPLAIN DELETE FROM users WHERE id = 1",
        ] {
            assert!(
                warnings(sql, &Engine::ClickHouse).unwrap().is_empty(),
                "{sql}"
            );
        }
    }

    #[test]
    fn comments_cannot_hide_dangerous_sql() {
        for prefix in [
            "# maintenance\n",
            "#! maintenance\n",
            "// maintenance\n",
            "-- maintenance\r",
            "/* nested /* note */ note */",
        ] {
            assert_eq!(
                warnings(&format!("{prefix}DROP TABLE users"), &Engine::ClickHouse).unwrap(),
                vec![Warning::Drop],
                "{prefix}"
            );
        }
        assert_eq!(
            warnings("-- maintenance\rDELETE FROM users", &Engine::PostgreSql).unwrap(),
            vec![Warning::DeleteWithoutWhere]
        );
    }

    #[test]
    fn cte_names_cannot_mask_the_main_statement() {
        for cte in [
            "WITH insert AS (SELECT 1)",
            "WITH merge (id) AS NOT MATERIALIZED (SELECT 1)",
            "WITH update AS (SELECT 1), delete AS MATERIALIZED (SELECT 2)",
            "WITH RECURSIVE insert (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM insert WHERE id < 3) SEARCH DEPTH FIRST BY id SET update",
            "WITH RECURSIVE merge (id) AS (SELECT 1) CYCLE id SET update USING insert",
            "WITH RECURSIVE merge (id) AS (SELECT 1) SEARCH BREADTH FIRST BY id SET insert CYCLE id SET update TO true DEFAULT false USING delete",
        ] {
            let sql = format!("{cte} DELETE FROM users");
            assert_eq!(warnings(&sql, &Engine::PostgreSql).unwrap(), vec![Warning::DeleteWithoutWhere], "{sql}");
            let safe = format!("{cte} SELECT * FROM users");
            assert!(warnings(&safe, &Engine::PostgreSql).unwrap().is_empty(), "{safe}");
        }
    }

    #[test]
    fn keyword_identifiers_in_expressions_are_not_commands() {
        for sql in [
            "SELECT coalesce(update, 0) FROM stats",
            "INSERT INTO stats (update) VALUES (1)",
            "CREATE TABLE stats (drop text)",
            "SELECT (truncate), f(delete, update) FROM stats",
        ] {
            for engine in [Engine::PostgreSql, Engine::ClickHouse] {
                assert!(warnings(sql, &engine).unwrap().is_empty(), "{sql}");
            }
        }
    }

    #[test]
    fn postgres_escape_continuations_and_session_string_modes_do_not_hide_where() {
        for sql in [
            "UPDATE users SET name = E'prefix'\n'\\' WHERE id = 1 -- '",
            "UPDATE users SET name = 'prefix\\' WHERE id = 1 -- '",
        ] {
            assert_eq!(
                warnings(sql, &Engine::PostgreSql).unwrap(),
                vec![Warning::UpdateWithoutWhere],
                "{sql}"
            );
        }
        assert!(warnings(
            "SELECT $текст$it's fine; DROP TABLE users$текст$",
            &Engine::PostgreSql
        )
        .unwrap()
        .is_empty());
    }

    #[test]
    fn clickhouse_insert_format_data_is_not_sql() {
        for sql in [
            "INSERT INTO people FORMAT CSV\n1,O'Brien",
            "INSERT INTO strings FORMAT TSV\nleft parenthesis (",
            "INSERT INTO people (name) SETTINGS async_insert = 1 FORMAT CSV\nDELETE FROM users",
        ] {
            assert!(
                warnings(sql, &Engine::ClickHouse).unwrap().is_empty(),
                "{sql}"
            );
        }
        assert_eq!(
            warnings(
                "INSERT INTO format VALUES (1); DROP TABLE users",
                &Engine::ClickHouse
            )
            .unwrap(),
            vec![Warning::Drop]
        );
    }
}
