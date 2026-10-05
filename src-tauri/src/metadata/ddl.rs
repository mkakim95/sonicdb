// DESIGN section 17 rules out a semantic resolver in v1, so this decides only
// whether a submission *might* have changed the schema. It is deliberately
// biased toward saying yes: a false positive costs one reload, a false negative
// leaves a wrong tree until the entry expires.

const KEYWORDS: [&str; 13] = [
    "create", "alter", "drop", "truncate", "rename", "comment", "grant", "revoke", "refresh",
    "attach", "detach", "exchange", "optimize",
];

#[derive(Default)]
struct Statement {
    first: Option<String>,
    into: bool,
}

impl Statement {
    fn changes_schema(&self) -> bool {
        match self.first.as_deref() {
            Some(word) if KEYWORDS.contains(&word) => true,
            // SELECT ... INTO may start with WITH. For a CTE, conservatively
            // invalidate on INTO rather than resolve the full statement grammar.
            // Ordinary INSERT INTO still leaves the cache alone.
            Some("select" | "with") => self.into,
            _ => false,
        }
    }
}

pub fn touches_schema(sql: &str) -> bool {
    match scan(sql) {
        // Text that does not tokenize is ambiguous, so it counts as a change.
        None => true,
        Some(statements) => statements.iter().any(Statement::changes_schema),
    }
}

/// Split into statements, skipping comments, string literals and quoted
/// identifiers. Returns None when a literal or comment never closes.
fn scan(sql: &str) -> Option<Vec<Statement>> {
    let chars: Vec<char> = sql.chars().collect();
    let mut statements = Vec::new();
    let mut current = Statement::default();
    let mut index = 0;
    while index < chars.len() {
        let character = chars[index];
        let next = chars.get(index + 1).copied();
        match character {
            '-' if next == Some('-') => {
                while index < chars.len() && chars[index] != '\n' {
                    index += 1;
                }
            }
            '/' if next == Some('*') => {
                // PostgreSQL block comments nest, so depth is tracked.
                let mut depth = 0;
                loop {
                    if index >= chars.len() {
                        return None;
                    }
                    if chars[index] == '/' && chars.get(index + 1) == Some(&'*') {
                        depth += 1;
                        index += 2;
                    } else if chars[index] == '*' && chars.get(index + 1) == Some(&'/') {
                        depth -= 1;
                        index += 2;
                        if depth == 0 {
                            break;
                        }
                    } else {
                        index += 1;
                    }
                }
            }
            // PostgreSQL escapes a quote by doubling it; ClickHouse also allows
            // a backslash. Both are honoured so neither dialect can smuggle a
            // terminator past this scanner.
            '\'' => index = skip_quoted(&chars, index, '\'', true)?,
            '"' => index = skip_quoted(&chars, index, '"', false)?,
            '`' => index = skip_quoted(&chars, index, '`', false)?,
            '$' => match dollar_tag(&chars, index) {
                Some(tag) => index = skip_dollar_quoted(&chars, index, &tag)?,
                None => index += 1,
            },
            ';' => {
                statements.push(std::mem::take(&mut current));
                index += 1;
            }
            _ if character.is_alphanumeric() || character == '_' => {
                let start = index;
                while index < chars.len() && (chars[index].is_alphanumeric() || chars[index] == '_')
                {
                    index += 1;
                }
                let word: String = chars[start..index]
                    .iter()
                    .collect::<String>()
                    .to_lowercase();
                if current.first.is_none() {
                    current.first = Some(word);
                } else if word == "into" {
                    current.into = true;
                }
            }
            _ => index += 1,
        }
    }
    statements.push(current);
    Some(statements)
}

fn skip_quoted(chars: &[char], start: usize, quote: char, backslash: bool) -> Option<usize> {
    let mut index = start + 1;
    while index < chars.len() {
        if backslash && chars[index] == '\\' {
            index += 2;
            continue;
        }
        if chars[index] == quote {
            if chars.get(index + 1) == Some(&quote) {
                index += 2;
                continue;
            }
            return Some(index + 1);
        }
        index += 1;
    }
    None
}

/// Recognize a PostgreSQL dollar quote opener, returning its tag.
fn dollar_tag(chars: &[char], start: usize) -> Option<String> {
    let mut index = start + 1;
    let mut tag = String::new();
    while index < chars.len() && (chars[index].is_alphanumeric() || chars[index] == '_') {
        tag.push(chars[index]);
        index += 1;
    }
    (chars.get(index) == Some(&'$')).then_some(tag)
}

fn skip_dollar_quoted(chars: &[char], start: usize, tag: &str) -> Option<usize> {
    let closer: Vec<char> = format!("${tag}$").chars().collect();
    let mut index = start + closer.len();
    while index + closer.len() <= chars.len() {
        if chars[index..index + closer.len()] == closer[..] {
            return Some(index + closer.len());
        }
        index += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statements_that_may_change_the_schema_are_detected() {
        for sql in [
            "CREATE TABLE t (x int)",
            "  \n\t create table t ()",
            "-- a note\nDROP TABLE t",
            "/* note */ ALTER TABLE t ADD COLUMN c int",
            "/* outer /* inner */ still outer */ TRUNCATE t",
            "SELECT 1; CREATE TABLE t ()",
            "BEGIN; DROP TABLE t; COMMIT",
            "ATTACH TABLE t",
            "DETACH TABLE t",
            "EXCHANGE TABLES a AND b",
            "OPTIMIZE TABLE t FINAL",
            "REFRESH MATERIALIZED VIEW v",
            "GRANT SELECT ON t TO someone",
            "REVOKE SELECT ON t FROM someone",
            "COMMENT ON TABLE t IS 'note'",
            "RENAME TABLE a TO b",
            // PostgreSQL creates a table from this form.
            "SELECT * INTO backup FROM t",
            "WITH seed AS (SELECT 1 AS id) SELECT * INTO new_table FROM seed",
            "WITH RECURSIVE seed AS (SELECT 1) SELECT * INTO TEMP TABLE backup FROM seed",
        ] {
            assert!(touches_schema(sql), "missed {sql:?}");
        }
    }

    #[test]
    fn object_scripts_and_role_changes_invalidate_the_tree() {
        for sql in [
            "CREATE FUNCTION \"s\".\"f\"() RETURNS int LANGUAGE sql AS 'SELECT 1'",
            "DROP FUNCTION \"s\".\"f\"(\"pg_catalog\".\"int4\")",
            "ALTER SEQUENCE \"s\".\"n\" RESTART WITH 5",
            "CREATE ROLE \"r\" NOLOGIN",
            "GRANT \"group\" TO \"member\"",
            "REVOKE \"group\" FROM \"member\"",
            "ALTER ROLE \"r\" WITH LOGIN",
            "DROP USER `u`",
            "CREATE OR REPLACE DICTIONARY `d`.`x` (id UInt64) PRIMARY KEY id",
            "CREATE EXTENSION \"file_fdw\"",
        ] {
            assert!(touches_schema(sql), "{sql}");
        }
    }

    #[test]
    fn reads_and_writes_that_leave_the_schema_alone_are_not_flagged() {
        for sql in [
            "",
            "   \n  ",
            "SELECT 1",
            "SELECT 1 -- CREATE TABLE t",
            "-- CREATE TABLE t\nSELECT 1",
            "/* DROP TABLE t */ SELECT 1",
            // A keyword inside a literal is data, not a statement.
            "SELECT 'CREATE TABLE t'",
            "SELECT 'it''s; DROP TABLE t'",
            "SELECT 'back\\'slash; DROP TABLE t'",
            "SELECT \"create\" FROM t",
            "SELECT `drop` FROM t",
            "SELECT $$DROP TABLE t$$",
            "SELECT $tag$CREATE TABLE t$tag$",
            "INSERT INTO t VALUES (1)",
            "UPDATE t SET x = 1",
            "DELETE FROM t WHERE x = 1",
            "WITH a AS (SELECT 1) SELECT * FROM a",
            "SELECT * FROM t WHERE id = $1",
        ] {
            assert!(!touches_schema(sql), "wrongly flagged {sql:?}");
        }
    }

    #[test]
    fn text_that_does_not_tokenize_is_treated_as_a_change() {
        for sql in [
            "SELECT 'unterminated",
            "/* unterminated",
            "SELECT $$unterminated",
            "SELECT \"unterminated",
            "/* nested /* only closed once */",
        ] {
            assert!(touches_schema(sql), "ambiguous text was trusted: {sql:?}");
        }
    }

    #[test]
    fn detection_reads_the_statement_start_rather_than_searching_the_text() {
        // The keyword appears, but never where a statement begins.
        assert!(!touches_schema("SELECT create_date FROM t"));
        assert!(!touches_schema("SELECT x AS dropped FROM t"));
        assert!(!touches_schema("SELECT * FROM alter_log"));
        // A megabyte of SELECT stays cheap and stays negative.
        let wide = format!("SELECT {} FROM t", vec!["column_name"; 60_000].join(", "));
        assert!(wide.len() > 700_000);
        assert!(!touches_schema(&wide));
    }
}
