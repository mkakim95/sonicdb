//! Shared lexical boundaries for read-only enforcement and query warnings.
//! Values and quoted names are opaque: their contents are never SQL keywords.
use crate::connections::model::Engine;

#[derive(Clone, Copy, Debug)]
pub(super) enum Token<'a> {
    Word(&'a str),
    Identifier(&'a str),
    Value(&'a str),
    Symbol(u8),
}

impl Token<'_> {
    pub fn is_word(&self, expected: &str) -> bool {
        matches!(self, Self::Word(word) if word.eq_ignore_ascii_case(expected))
    }
}

/// An EXPLAIN option name can be quoted. Treat an escaped option name as
/// potentially ANALYZE without trying to implement PostgreSQL's UESCAPE rules.
pub(super) fn analyze_option(option: &[Token<'_>]) -> bool {
    matches!(option.first(), Some(Token::Word(name) | Token::Identifier(name))
        if name.eq_ignore_ascii_case("ANALYZE") || name.eq_ignore_ascii_case("ANALYSE"))
        || matches!(option, [u, Token::Symbol(b'&'), Token::Identifier(_), ..] if u.is_word("U"))
}

pub(super) fn scan<'a>(sql: &'a str, engine: &Engine) -> Result<Vec<Token<'a>>, ()> {
    scan_with_string_mode(sql, engine, false)
}

pub(super) fn scan_with_string_mode<'a>(
    sql: &'a str,
    engine: &Engine,
    legacy_strings: bool,
) -> Result<Vec<Token<'a>>, ()> {
    scan_boundaries(sql, engine, legacy_strings, &mut |_, _| {})
}

/// Use the same lexical rules as the safety gate, including raw INSERT data.
pub(super) fn split_statements<'a>(sql: &'a str, engine: &Engine) -> Result<Vec<&'a str>, ()> {
    let mut statements = Vec::new();
    let mut start = 0;
    scan_boundaries(sql, engine, false, &mut |end, has_tokens| {
        if has_tokens {
            // Trailing whitespace can be part of an INSERT FORMAT payload.
            statements.push(sql[start..end].trim_start());
        }
        start = end;
    })?;
    Ok(statements)
}

pub(super) fn parenthesis_closures(tokens: &[Token<'_>]) -> Result<Vec<usize>, ()> {
    let mut closes = vec![0; tokens.len()];
    let mut opens = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        match token {
            Token::Symbol(b'(') => opens.push(i),
            Token::Symbol(b')') => closes[opens.pop().ok_or(())?] = i,
            _ => (),
        }
    }
    if !opens.is_empty() {
        return Err(());
    }
    Ok(closes)
}

/// Walk CTE definitions before reading the verb. Names and SEARCH/CYCLE
/// columns may be unreserved keywords. The body callback takes its opener.
pub(super) fn after_ctes(
    tokens: &[Token<'_>],
    top: &[usize],
    with: usize,
    mut on_body: impl FnMut(usize),
) -> Option<usize> {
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
        on_body(top[i]);
        i += 1;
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

fn scan_boundaries<'a>(
    sql: &'a str,
    engine: &Engine,
    legacy_strings: bool,
    boundary: &mut impl FnMut(usize, bool),
) -> Result<Vec<Token<'a>>, ()> {
    let bytes = sql.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;
    let mut escaped_continuation = false;
    let mut gap_newline = false;
    let mut parens = 0usize;
    let mut statement_start = 0;
    while i < bytes.len() {
        match bytes[i] {
            c if c.is_ascii_whitespace() => {
                gap_newline |= matches!(c, b'\n' | b'\r');
                i += 1;
            }
            c if (c == b'-' && bytes.get(i + 1) == Some(&b'-'))
                || (*engine == Engine::ClickHouse
                    && ((c == b'/' && bytes.get(i + 1) == Some(&b'/'))
                        || (c == b'#' && matches!(bytes.get(i + 1), Some(b' ' | b'!'))))) =>
            {
                i += 2;
                while i < bytes.len() && !matches!(bytes[i], b'\n' | b'\r') {
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                i += 2;
                let mut depth = 1;
                while i < bytes.len() && depth > 0 {
                    if bytes[i..].starts_with(b"/*") {
                        depth += 1;
                        i += 2;
                    } else if bytes[i..].starts_with(b"*/") {
                        depth -= 1;
                        i += 2;
                    } else {
                        gap_newline |= matches!(bytes[i], b'\n' | b'\r');
                        i += 1;
                    }
                }
                if depth != 0 {
                    return Err(());
                }
            }
            c @ (b'\'' | b'"' | b'`') if c != b'`' || *engine == Engine::ClickHouse => {
                let quote = c;
                let escapes = *engine == Engine::ClickHouse
                    || (quote == b'\''
                        && (*engine == Engine::Redshift
                            || legacy_strings
                            || (escaped_continuation && gap_newline)))
                    || (quote == b'\''
                        && i > 0
                        && matches!(bytes[i - 1], b'e' | b'E')
                        && (i < 2 || !identifier_byte(bytes[i - 2])));
                i += 1;
                let start = i;
                let mut closed = false;
                while i < bytes.len() {
                    if escapes && bytes[i] == b'\\' && i + 1 < bytes.len() {
                        i += 2;
                    } else if bytes[i] == quote {
                        let end = i;
                        i += 1;
                        if bytes.get(i) == Some(&quote) {
                            i += 1;
                        } else {
                            tokens.push(if quote == b'\'' {
                                Token::Value(&sql[start..end])
                            } else {
                                Token::Identifier(&sql[start..end])
                            });
                            closed = true;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                if !closed {
                    return Err(());
                }
                // PostgreSQL continues E-strings across a newline without
                // repeating E on subsequent quoted segments.
                escaped_continuation = quote == b'\'' && escapes;
                gap_newline = false;
            }
            b'$' => {
                escaped_continuation = false;
                gap_newline = false;
                let mut end = i + 1;
                if bytes
                    .get(end)
                    .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_' || *c >= 128)
                {
                    end += 1;
                    while bytes
                        .get(end)
                        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c >= 128)
                    {
                        end += 1;
                    }
                }
                if bytes.get(end) != Some(&b'$') {
                    tokens.push(Token::Symbol(b'$'));
                    i += 1;
                    continue;
                }
                let marker = &bytes[i..=end];
                let start = end + 1;
                let close = bytes[start..]
                    .windows(marker.len())
                    .position(|w| w == marker)
                    .ok_or(())?;
                tokens.push(Token::Value(&sql[start..start + close]));
                i = start + close + marker.len();
            }
            c if c.is_ascii_alphabetic() || c == b'_' || c >= 128 => {
                escaped_continuation = false;
                gap_newline = false;
                let start = i;
                i += 1;
                while i < bytes.len() && identifier_byte(bytes[i]) {
                    i += 1;
                }
                let raw_data = *engine == Engine::ClickHouse
                    && parens == 0
                    && raw_insert_format(&tokens[statement_start..]);
                tokens.push(Token::Word(&sql[start..i]));
                // Everything after INSERT ... FORMAT <name> is data, parsed
                // by ClickHouse's format reader, including quotes and ';'.
                if raw_data {
                    boundary(bytes.len(), true);
                    return Ok(tokens);
                }
            }
            c => {
                escaped_continuation = false;
                gap_newline = false;
                tokens.push(Token::Symbol(c));
                match c {
                    b'(' => parens += 1,
                    b')' => parens = parens.saturating_sub(1),
                    b';' if parens == 0 => {
                        boundary(i + 1, tokens.len() - 1 > statement_start);
                        statement_start = tokens.len();
                    }
                    _ => (),
                }
                i += 1;
            }
        }
    }
    boundary(bytes.len(), tokens.len() > statement_start);
    Ok(tokens)
}

fn raw_insert_format(tokens: &[Token<'_>]) -> bool {
    if tokens.len() < 4
        || !tokens[0].is_word("INSERT")
        || !tokens[1].is_word("INTO")
        || !tokens.last().is_some_and(|token| token.is_word("FORMAT"))
    {
        return false;
    }
    let previous = &tokens[tokens.len() - 2];
    if previous.is_word("INTO") || matches!(previous, Token::Symbol(b'.')) {
        return false;
    }
    let mut depth = 0usize;
    for token in &tokens[2..tokens.len() - 1] {
        match token {
            Token::Symbol(b'(') => depth += 1,
            Token::Symbol(b')') => depth = depth.saturating_sub(1),
            _ if depth == 0 && (token.is_word("SELECT") || token.is_word("VALUES")) => {
                return false
            }
            _ => (),
        }
    }
    depth == 0
}

fn identifier_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$') || c >= 128
}

#[cfg(test)]
mod script_tests {
    use super::*;

    #[test]
    fn script_boundaries_ignore_quoted_and_commented_terminators() {
        let sql = ";; -- first;\nSELECT ';', \"a;b\", `c;d`, $$x;y$$, 'escaped\\\';value'; // gap;\n# note;\n/* nested /* ; */ */ SELECT 2; -- tail;";
        let statements = split_statements(sql, &Engine::ClickHouse).unwrap();
        assert_eq!(statements.len(), 2);
        assert!(statements[0].ends_with("'escaped\\\';value';"));
        assert!(statements[1].ends_with("SELECT 2;"));
        assert!(
            split_statements("; /* only comments; */ ; -- tail", &Engine::ClickHouse)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn raw_insert_format_payload_is_never_split_or_scanned_as_sql() {
        let data = "INSERT INTO `sample` (x) FORMAT CSV\n7;raw'value\n8;value \t\n";
        let sql = format!("SELECT 1; {data}");
        assert_eq!(
            split_statements(&sql, &Engine::ClickHouse).unwrap(),
            vec!["SELECT 1;", data]
        );
        for sql in [
            "INSERT INTO format VALUES (';'); SELECT 2;",
            "INSERT INTO sample SELECT 1 FORMAT CSV; SELECT 2;",
        ] {
            assert_eq!(
                split_statements(sql, &Engine::ClickHouse).unwrap().len(),
                2,
                "{sql}"
            );
        }
    }

    #[test]
    fn malformed_scripts_are_rejected_before_any_statement_is_sent() {
        for sql in [
            "SELECT 1; SELECT 'unclosed",
            "SELECT 1; /* unclosed",
            "SELECT 1; SELECT $$unclosed",
        ] {
            assert!(split_statements(sql, &Engine::ClickHouse).is_err(), "{sql}");
        }
    }
}

#[cfg(test)]
#[test]
fn redshift_strings_escape_quotes_without_a_prefix() {
    let sql = r"SELECT 'inside\'; still inside'; SELECT 2;";
    assert_eq!(split_statements(sql, &Engine::Redshift).unwrap().len(), 2);
}
