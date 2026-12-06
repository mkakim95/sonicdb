use super::sql_scan::{after_ctes, parenthesis_closures, scan, scan_with_string_mode, Token};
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
    let closes = parenthesis_closures(tokens).map_err(|_| SCAN_ERROR)?;
    let mut warnings = Vec::new();
    let mut pending = vec![(0, tokens.len())];
    while let Some((start, end)) = pending.pop() {
        let mut i = start;
        while i < end {
            let mut top = Vec::new();
            let mut children = Vec::new();
            while i < end && !matches!(tokens[i], Token::Symbol(b';')) {
                // PostgreSQL treats U&"name" [UESCAPE 'c'] as one identifier.
                // Keep the raw tokens intact for EXPLAIN and read-only checks.
                if *engine == Engine::PostgreSql
                    && tokens[i].is_word("U")
                    && matches!(
                        &tokens[i + 1..end],
                        [Token::Symbol(b'&'), Token::Identifier(_), ..]
                    )
                {
                    top.push(i + 2);
                    i += 3;
                    if matches!(&tokens[i..end], [keyword, Token::Value(_), ..] if keyword.is_word("UESCAPE"))
                    {
                        i += 2;
                    }
                    continue;
                }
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
                let options = &tokens[command + 1..inner];
                let executes =
                    if let [Token::Symbol(b'('), options @ .., Token::Symbol(b')')] = options {
                        options
                            .split(|t| matches!(t, Token::Symbol(b',')))
                            .any(|option| {
                                super::sql_scan::analyze_option(option)
                                    && !disabled_option(&option[1..])
                            })
                    } else {
                        options
                            .iter()
                            .any(|t| t.is_word("ANALYZE") || t.is_word("ANALYSE"))
                    };
                if !executes {
                    continue;
                }
                command = inner;
            }
            if tokens[command].is_word("WITH") {
                if let Some(inner) = after_ctes(tokens, &top, command, |_| {}) {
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
            let delete_target = next.is_some_and(|token| {
                token.is_word("FROM")
                    || (*engine == Engine::Redshift
                        && matches!(token, Token::Word(_) | Token::Identifier(_)))
            });
            let reason = if tokens[command].is_word("DELETE") && delete_target && !has_where {
                Some(Warning::DeleteWithoutWhere)
            } else if tokens[command].is_word("UPDATE") && update_target && has_set && !has_where {
                Some(Warning::UpdateWithoutWhere)
            } else if start == 0
                && tokens[command].is_word("ALTER")
                && alter_drops_data(tokens, &top[command_at..], engine)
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

/// `ALTER TABLE … DROP [COLUMN] x` deletes a column's data, and ClickHouse's
/// `DROP PARTITION` and `DROP PART` delete rows. Dropping a constraint, an
/// index, a projection or statistics deletes no data. Actions are separated
/// by top-level commas, and each starts with its verb.
fn alter_drops_data(tokens: &[Token<'_>], statement: &[usize], engine: &Engine) -> bool {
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
    i += 1; // The table's name (up to three parts: db.schema.table).
    let mut dots = 0;
    while dots < 2 && matches!(token(i), Some(Token::Symbol(b'.'))) {
        i += 2;
        dots += 1;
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
            // PostgreSQL allows DROP <column> without the COLUMN keyword.
            let keeps_data = word(i + 1, "CONSTRAINT")
                || (*engine == Engine::ClickHouse
                    && ["INDEX", "PROJECTION", "STATISTICS", "STATISTIC"]
                        .iter()
                        .any(|verb| word(i + 1, verb)));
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

// Only an entire, unambiguous false value can suppress the warning.
fn disabled_option(value: &[Token<'_>]) -> bool {
    match value {
        [Token::Word(value) | Token::Value(value) | Token::Identifier(value)] => {
            ["false", "off", "no", "0"]
                .iter()
                .any(|v| value.eq_ignore_ascii_case(v))
        }
        [Token::Symbol(b'0')] => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn security_explain_checks_complete_options_before_classifying_a_write() {
        let engine = Engine::PostgreSql;
        for option in [
            r#""analyze""#,
            r#"U&"analy\007ae""#,
            "ANALYZE 01",
            "ANALYZE 0x1",
        ] {
            let sql = format!("EXPLAIN ({option}) UPDATE fixture SET n = 1");
            assert_eq!(
                warnings(&sql, &engine).unwrap(),
                vec![Warning::UpdateWithoutWhere],
                "{option}"
            );
        }
        for option in ["ANALYZE 0", r#""analyze" false"#, "FORMAT JSON"] {
            assert!(warnings(
                &format!("EXPLAIN ({option}) UPDATE fixture SET n = 1"),
                &engine
            )
            .unwrap()
            .is_empty());
        }
        assert!(!super::super::read_only::allows_sql(
            r#"EXPLAIN ("analyze") SELECT 1"#
        ));
    }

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
    fn postgres_unicode_identifiers_preserve_statement_structure() {
        let pg = |sql| warnings(sql, &Engine::PostgreSql).unwrap();
        for sql in [
            r#"ALTER TABLE U&"t" DROP COLUMN c"#,
            r#"ALTER TABLE ONLY u&"s".U&"t!0062" UESCAPE '!' DROP c"#,
        ] {
            assert_eq!(pg(sql), [Warning::AlterDrop], "{sql}");
        }
        assert_eq!(
            pg(r#"WITH U&"x" AS (SELECT 1) UPDATE t SET flag = true"#),
            [Warning::UpdateWithoutWhere]
        );
        assert_eq!(
            pg(r#"WITH a AS (SELECT 1), u&"!0078" UESCAPE '!' (id) AS (SELECT 2) DELETE FROM t"#),
            [Warning::DeleteWithoutWhere]
        );
        for sql in [
            r#"WITH U&"x" AS (SELECT 1) UPDATE t SET flag = true WHERE id = 1"#,
            r#"ALTER TABLE U&"t" ALTER COLUMN c DROP DEFAULT"#,
            r#"ALTER TABLE U&"t" DROP CONSTRAINT k"#,
        ] {
            assert!(pg(sql).is_empty(), "{sql}");
        }
    }

    #[test]
    fn postgres_shorthand_drop_can_name_a_column_after_a_clickhouse_object() {
        for name in ["index", "projection", "statistics", "statistic"] {
            let sql = format!("ALTER TABLE t DROP {name}");
            assert_eq!(
                warnings(&sql, &Engine::PostgreSql).unwrap(),
                [Warning::AlterDrop]
            );
        }
    }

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

    #[test]
    fn postgres_backticks_redshift_delete_and_three_part_alter_drop_are_detected() {
        assert_eq!(
            warnings("SELECT `a; DROP TABLE users", &Engine::PostgreSql).unwrap(),
            vec![Warning::Drop]
        );
        assert_eq!(
            warnings("DELETE users;", &Engine::Redshift).unwrap(),
            vec![Warning::DeleteWithoutWhere]
        );
        assert!(warnings("DELETE users WHERE id = 1;", &Engine::Redshift)
            .unwrap()
            .is_empty());
        assert_eq!(
            warnings(
                "ALTER TABLE db.public.users DROP COLUMN email",
                &Engine::PostgreSql
            )
            .unwrap(),
            vec![Warning::AlterDrop]
        );
    }
}
