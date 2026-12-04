//! Remove password literals from the copy kept for history, never from execution.
use super::sql_scan::{scan, scan_with_string_mode, Token};
use crate::connections::model::Engine;
use std::ops::Range;

pub(crate) const REMOVED: &str = "/* password removed by SonicDB */";
pub(crate) const UNREADABLE: &str =
    "-- SonicDB did not keep this statement: it mentions a password and could not be read.";
const REDSHIFT_SECRET_OPTIONS: &[&str] = &[
    "credentials",
    "access_key_id",
    "secret_access_key",
    "session_token",
    "master_symmetric_key",
];

pub(crate) fn for_history(sql: &str, engine: &Engine) -> String {
    let lower = sql.to_ascii_lowercase();
    let redshift_credentials = *engine == Engine::Redshift
        && REDSHIFT_SECRET_OPTIONS
            .iter()
            .any(|word| lower.contains(word));
    // A connection keyword can itself be split across continued literals.
    let continued_strings = engine.is_postgres_wire()
        && sql.contains(['\n', '\r'])
        && sql.bytes().filter(|byte| *byte == b'\'').take(4).count() == 4;
    if !redshift_credentials
        && !continued_strings
        && !["password", "identified", "://"]
            .iter()
            .any(|word| lower.contains(word))
    {
        return sql.to_string();
    }
    let standard = scan(sql, engine).map(|tokens| sensitive_ranges(sql, &tokens, engine));
    let mut ranges = if *engine == Engine::PostgreSql && sql.contains('\\') {
        let legacy = scan_with_string_mode(sql, engine, true)
            .map(|tokens| sensitive_ranges(sql, &tokens, engine));
        match (standard, legacy) {
            (Ok(mut a), Ok(b)) => {
                a.extend(b);
                a
            }
            (Ok(a), Err(_)) | (Err(_), Ok(a)) => a,
            (Err(_), Err(_)) => return UNREADABLE.to_string(),
        }
    } else {
        match standard {
            Ok(ranges) => ranges,
            Err(_) => return UNREADABLE.to_string(),
        }
    };
    if ranges.is_empty() {
        return sql.to_string();
    }
    ranges.sort_unstable_by_key(|range| (range.start, range.end));
    let mut merged: Vec<Range<usize>> = Vec::with_capacity(ranges.len());
    for range in ranges {
        if let Some(last) = merged.last_mut() {
            if range.start <= last.end {
                last.end = last.end.max(range.end);
                continue;
            }
        }
        merged.push(range);
    }
    let mut result = String::with_capacity(sql.len());
    let mut start = 0;
    for range in merged {
        result.push_str(&sql[start..range.start]);
        result.push_str(REMOVED);
        start = range.end;
    }
    result.push_str(&sql[start..]);
    result
}

fn sensitive_ranges(sql: &str, tokens: &[Token<'_>], engine: &Engine) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut identified = false;
    let mut redshift_copy = false;
    let mut index = 0;
    while index < tokens.len() {
        let token = tokens[index];
        if matches!(token, Token::Symbol(b';')) {
            identified = false;
            redshift_copy = false;
        } else if *engine == Engine::Redshift && (token.is_word("COPY") || token.is_word("UNLOAD"))
        {
            redshift_copy = true;
        } else if token.is_word("IDENTIFIED") {
            identified = true;
        }
        let password = token.is_word("PASSWORD")
            || matches!(token, Token::Identifier(name) if name.eq_ignore_ascii_case("password"));
        let cloud = redshift_copy
            && REDSHIFT_SECRET_OPTIONS
                .iter()
                .any(|word| token.is_word(word));
        let sensitive = password || (identified && token.is_word("BY")) || cloud;
        let mut value_index = index + 1;
        if password && matches!(tokens.get(value_index), Some(Token::Symbol(b'='))) {
            value_index += 1;
        }
        if cloud
            && tokens
                .get(value_index)
                .is_some_and(|token| token.is_word("AS"))
        {
            value_index += 1;
        }
        let value_index = if sensitive {
            literal_index(tokens, value_index)
        } else if matches!(token, Token::Value(_)) {
            Some(index)
        } else {
            None
        };
        if let Some(value_index) = value_index {
            let group = literal_group(sql, tokens, value_index, engine);
            if sensitive
                || contains_credentials(&group.value)
                || (*engine == Engine::Redshift && nested_redshift_credentials(&group.value))
            {
                ranges.push(group.range);
            }
            index = group.next;
        } else {
            index += 1;
        }
    }
    ranges
}

/// Prefixes are separate scanner tokens, not part of the borrowed value.
fn literal_index(tokens: &[Token<'_>], index: usize) -> Option<usize> {
    match tokens.get(index)? {
        Token::Value(_) => Some(index),
        token if token.is_word("E") => literal_index_value(tokens, index + 1),
        token
            if token.is_word("U") && matches!(tokens.get(index + 1), Some(Token::Symbol(b'&'))) =>
        {
            literal_index_value(tokens, index + 2)
        }
        _ => None,
    }
}

fn literal_index_value(tokens: &[Token<'_>], index: usize) -> Option<usize> {
    matches!(tokens.get(index), Some(Token::Value(_))).then_some(index)
}

struct LiteralGroup {
    range: Range<usize>,
    value: String,
    next: usize,
}

fn literal_range(sql: &str, value: &str) -> (Range<usize>, bool) {
    // The scanner borrows raw contents from this exact input, including escapes.
    let start = value.as_ptr() as usize - sql.as_ptr() as usize;
    let end = start + value.len();
    if sql.as_bytes()[start - 1] == b'\'' {
        (start - 1..end + 1, true)
    } else {
        let opening = sql[..start - 1]
            .rfind('$')
            .expect("a scanned dollar delimiter");
        (opening..end + start - opening, false)
    }
}

fn literal_group(sql: &str, tokens: &[Token<'_>], index: usize, engine: &Engine) -> LiteralGroup {
    let Token::Value(value) = tokens[index] else {
        unreachable!()
    };
    let (mut range, single_quoted) = literal_range(sql, value);
    let mut value = value.to_string();
    if single_quoted && range.start > 0 {
        if tokens
            .get(index.wrapping_sub(1))
            .is_some_and(|token| token.is_word("E"))
            && matches!(sql.as_bytes()[range.start - 1], b'e' | b'E')
        {
            range.start -= 1;
        } else if range.start >= 2
            && matches!(sql.as_bytes()[range.start - 2], b'u' | b'U')
            && sql.as_bytes()[range.start - 1] == b'&'
            && tokens
                .get(index.wrapping_sub(2))
                .is_some_and(|token| token.is_word("U"))
        {
            range.start -= 2;
        }
    }
    let mut next = index + 1;
    if engine.is_postgres_wire() && single_quoted {
        // PostgreSQL concatenates these segments before interpreting PASSWORD.
        // Retaining a suffix would create a valid command setting a new secret.
        while let Some(Token::Value(segment)) = tokens.get(next) {
            let (segment_range, quoted) = literal_range(sql, segment);
            if !quoted || !sql[range.end..segment_range.start].contains(['\n', '\r']) {
                break;
            }
            value.push_str(segment);
            range.end = segment_range.end;
            next += 1;
        }
        if tokens
            .get(next)
            .is_some_and(|token| token.is_word("UESCAPE"))
        {
            if let Some(Token::Value(escape)) = tokens.get(next + 1) {
                range.end = literal_range(sql, escape).0.end;
                next += 2;
            }
        }
    }
    LiteralGroup { range, value, next }
}

// Procedure bodies and dynamic SQL can hide a complete command inside one
// literal. Drop that literal when it carries a COPY or UNLOAD credential clause.
fn nested_redshift_credentials(value: &str) -> bool {
    let mut command = false;
    let mut credential = false;
    for word in value.split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_')) {
        command |= ["copy", "unload"]
            .iter()
            .any(|token| word.eq_ignore_ascii_case(token));
        credential |= REDSHIFT_SECRET_OPTIONS
            .iter()
            .any(|token| word.eq_ignore_ascii_case(token));
        if command && credential {
            return true;
        }
    }
    false
}

fn contains_credentials(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.match_indices("password").any(|(start, word)| {
        lower[start + word.len()..]
            .trim_start_matches(|c: char| c.is_ascii_whitespace())
            .starts_with('=')
    }) || url_has_password(value)
}

fn url_has_password(value: &str) -> bool {
    value.match_indices("://").any(|(start, _)| {
        let authority = value[start + 3..].split('/').next().unwrap_or_default();
        authority
            .split_once('@')
            .is_some_and(|(user, _)| user.contains(':'))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    macro_rules! redacts {
        ($name:ident, $engine:ident, $sql:expr, $expected:expr, $secret:expr) => {
            #[test]
            fn $name() {
                let result = for_history($sql, &Engine::$engine);
                assert_eq!(result, $expected);
                assert!(
                    !result.contains($secret),
                    "a password must not survive: {result}"
                );
                assert_eq!(for_history(&result, &Engine::$engine), result);
            }
        };
    }

    redacts!(
        role_password,
        PostgreSql,
        "CREATE ROLE app LOGIN PASSWORD 'hunter2'",
        format!("CREATE ROLE app LOGIN PASSWORD {REMOVED}"),
        "hunter2"
    );
    redacts!(
        doubled_quotes,
        PostgreSql,
        "ALTER USER app WITH ENCRYPTED PASSWORD 'it''s'",
        format!("ALTER USER app WITH ENCRYPTED PASSWORD {REMOVED}"),
        "it''s"
    );
    redacts!(
        dollar_quotes,
        PostgreSql,
        "ALTER ROLE app PASSWORD $$p1$$",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "p1"
    );
    redacts!(
        tagged_dollar_quotes,
        PostgreSql,
        "ALTER ROLE app PASSWORD $k$p2$k$",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "p2"
    );
    redacts!(
        unicode_dollar_tag,
        PostgreSql,
        "ALTER ROLE app PASSWORD $é$tag-secret$é$",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "tag-secret"
    );
    redacts!(
        mapping_password,
        PostgreSql,
        "CREATE USER MAPPING FOR app SERVER s OPTIONS (user 'u', password 'p3')",
        format!("CREATE USER MAPPING FOR app SERVER s OPTIONS (user 'u', password {REMOVED})"),
        "p3"
    );
    redacts!(
        connection_password,
        PostgreSql,
        "CREATE SUBSCRIPTION s CONNECTION 'host=h dbname=d password=p4' PUBLICATION p",
        format!("CREATE SUBSCRIPTION s CONNECTION {REMOVED} PUBLICATION p"),
        "p4"
    );
    redacts!(
        spaced_connection_password,
        PostgreSql,
        "SELECT 'host=h PASSWORD \t= spaced-secret'",
        format!("SELECT {REMOVED}"),
        "spaced-secret"
    );
    redacts!(
        url_password,
        PostgreSql,
        "SELECT dblink_connect('postgresql://u:p5@h/db')",
        format!("SELECT dblink_connect({REMOVED})"),
        "p5"
    );
    redacts!(
        column_password,
        PostgreSql,
        "UPDATE accounts SET password = 'p6' WHERE id = 1",
        format!("UPDATE accounts SET password = {REMOVED} WHERE id = 1"),
        "p6"
    );
    redacts!(
        quoted_column_password,
        PostgreSql,
        "UPDATE accounts SET \"password\" = 'quoted-secret'",
        format!("UPDATE accounts SET \"password\" = {REMOVED}"),
        "quoted-secret"
    );
    redacts!(
        escape_prefix,
        PostgreSql,
        "ALTER ROLE app PASSWORD E'escape-secret'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "escape-secret"
    );
    redacts!(
        lowercase_escape_prefix,
        PostgreSql,
        "ALTER ROLE app PASSWORD e'escaped\\'secret'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "secret"
    );
    redacts!(
        unicode_prefix,
        PostgreSql,
        "ALTER ROLE app PASSWORD U&'unicode-secret'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "unicode-secret"
    );
    redacts!(
        unicode_escape_clause,
        PostgreSql,
        "ALTER ROLE app PASSWORD U&'unicode!002Dsecret' UESCAPE '!'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "secret"
    );
    redacts!(
        continued_password,
        PostgreSql,
        "ALTER ROLE app PASSWORD 'first-part'\n'second-part'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "second-part"
    );
    redacts!(
        commented_continuation,
        PostgreSql,
        "ALTER ROLE app PASSWORD 'first-part' /* gap\n */ 'second-part'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "second-part"
    );
    redacts!(
        escaped_continuation,
        PostgreSql,
        "ALTER ROLE app PASSWORD E'first-part'\n'second\\'part'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "part"
    );
    redacts!(
        continued_connection_password,
        PostgreSql,
        "SELECT 'host=h password='\n'continued-secret'",
        format!("SELECT {REMOVED}"),
        "continued-secret"
    );
    redacts!(
        split_connection_keyword,
        PostgreSql,
        "SELECT 'host=h pass'\n'word = split-secret'",
        format!("SELECT {REMOVED}"),
        "split-secret"
    );
    redacts!(
        clickhouse_method,
        ClickHouse,
        "CREATE USER u IDENTIFIED WITH sha256_password BY 'p7'",
        format!("CREATE USER u IDENTIFIED WITH sha256_password BY {REMOVED}"),
        "p7"
    );
    redacts!(
        clickhouse_escaped_quote,
        ClickHouse,
        "ALTER USER u IDENTIFIED BY 'p8\\'q'",
        format!("ALTER USER u IDENTIFIED BY {REMOVED}"),
        "p8"
    );
    redacts!(
        clickhouse_statement_boundary,
        ClickHouse,
        "CREATE USER a IDENTIFIED BY 'p9'; SELECT 'by'",
        format!("CREATE USER a IDENTIFIED BY {REMOVED}; SELECT 'by'"),
        "p9"
    );
    redacts!(clickhouse_multiple_methods, ClickHouse, "CREATE USER u IDENTIFIED WITH sha256_password BY 'first-secret', plaintext_password BY 'second-secret'", format!("CREATE USER u IDENTIFIED WITH sha256_password BY {REMOVED}, plaintext_password BY {REMOVED}"), "secret");
    redacts!(two_passwords, PostgreSql, "CREATE USER MAPPING FOR a SERVER s OPTIONS (password 'x1'); ALTER ROLE b PASSWORD 'x2'", format!("CREATE USER MAPPING FOR a SERVER s OPTIONS (password {REMOVED}); ALTER ROLE b PASSWORD {REMOVED}"), "x2");
    redacts!(
        overlapping_rules,
        PostgreSql,
        "ALTER ROLE app PASSWORD 'password=overlap-secret'",
        format!("ALTER ROLE app PASSWORD {REMOVED}"),
        "overlap-secret"
    );
    redacts!(
        unclosed_quote,
        PostgreSql,
        "ALTER ROLE app PASSWORD 'unterminated",
        UNREADABLE,
        "unterminated"
    );
    redacts!(
        unclosed_url,
        PostgreSql,
        "SELECT 'postgresql://u:url-secret@h",
        UNREADABLE,
        "url-secret"
    );

    #[test]
    fn many_replacements_preserve_the_order_and_unicode_between_secrets() {
        let source = "ALTER ROLE app PASSWORD 'temporary-secret';\nSELECT 'résumé';\n";
        let expected = format!("ALTER ROLE app PASSWORD {REMOVED};\nSELECT 'résumé';\n");
        assert_eq!(
            for_history(&source.repeat(2048), &Engine::PostgreSql),
            expected.repeat(2048)
        );
    }

    #[test]
    fn ordinary_sql_stays_byte_identical() {
        for engine in [Engine::PostgreSql, Engine::ClickHouse] {
            for sql in [
                "ALTER ROLE app PASSWORD NULL",
                "SELECT password FROM accounts",
                "SELECT 'password reset'",
                "SELECT 'password help: https://example.test/a:b@c'",
                "SELECT 'https://example.test/'",
                "CREATE USER u IDENTIFIED WITH no_password",
                "SELECT 'café ✓'",
                "SELECT 1",
                "-- password in a comment is outside lexical redaction\nSELECT 1",
                "SELECT 'password' AS label, 'not-a-secret'",
            ] {
                assert_eq!(for_history(sql, &engine), sql, "{sql}");
            }
        }
    }

    #[test]
    fn empty_password_literals_are_removed_without_invalid_offsets() {
        for literal in ["''", "E''", "$$$$", "$tag$$tag$"] {
            assert_eq!(
                for_history(
                    &format!("ALTER ROLE app PASSWORD {literal}"),
                    &Engine::PostgreSql
                ),
                format!("ALTER ROLE app PASSWORD {REMOVED}")
            );
        }
    }
}

#[cfg(test)]
#[test]
fn redshift_history_removes_copy_and_unload_credentials() {
    let sql = "COPY t FROM 's3://bucket' CREDENTIALS AS 'test-secret'; UNLOAD ('select 1') TO 's3://bucket' ACCESS_KEY_ID 'key-example' SECRET_ACCESS_KEY AS 'secret-example' SESSION_TOKEN 'token-example'";
    let redacted = for_history(sql, &Engine::Redshift);
    for secret in [
        "test-secret",
        "key-example",
        "secret-example",
        "token-example",
    ] {
        assert!(!redacted.contains(secret));
    }
    assert_eq!(redacted.matches(REMOVED).count(), 4);
}

#[cfg(test)]
#[test]
fn redshift_history_removes_aws_credentials_in_procedure_bodies() {
    let sql = "CREATE PROCEDURE import_csv() AS $$ BEGIN COPY data FROM 's3://bucket' CREDENTIALS 'demo-secret'; END; $$ LANGUAGE plpgsql";
    let stored = for_history(sql, &Engine::Redshift);
    assert!(!stored.contains("demo-secret"));
    assert!(stored.contains(REMOVED));
}

#[cfg(test)]
#[test]
fn redshift_history_removes_master_symmetric_keys() {
    let sql = "COPY data FROM 's3://bucket' MASTER_SYMMETRIC_KEY AS 'key-copy' ENCRYPTED;
        UNLOAD ('SELECT 1') TO 's3://bucket' master_symmetric_key 'key-unload' ENCRYPTED;
        CREATE PROCEDURE unload_data() AS $$ BEGIN UNLOAD ('SELECT 1') TO 's3://bucket' MASTER_SYMMETRIC_KEY 'key-procedure' ENCRYPTED; END; $$ LANGUAGE plpgsql";
    let stored = for_history(sql, &Engine::Redshift);
    assert!(!stored.contains("key-copy"));
    assert!(!stored.contains("key-unload"));
    assert!(!stored.contains("key-procedure"));
    assert_eq!(stored.matches(REMOVED).count(), 3);
}

#[cfg(test)]
#[test]
fn postgres_legacy_backslash_escaping_does_not_leak_passwords() {
    let first = for_history(
        "ALTER ROLE app PASSWORD 'foo\\'bar\\'baz'",
        &Engine::PostgreSql,
    );
    assert!(!first.contains("foo"), "{first}");
    assert!(!first.contains("bar"), "{first}");
    assert!(!first.contains("baz"), "{first}");

    let second = for_history(
        "SELECT '\\''; ALTER ROLE app PASSWORD 'hunter2'; -- '",
        &Engine::PostgreSql,
    );
    assert!(!second.contains("hunter2"), "{second}");
}
