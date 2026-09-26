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

pub(super) fn scan<'a>(sql: &'a str, engine: &Engine) -> Result<Vec<Token<'a>>, ()> {
    scan_with_string_mode(sql, engine, false)
}

pub(super) fn scan_with_string_mode<'a>(
    sql: &'a str,
    engine: &Engine,
    legacy_strings: bool,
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
            b'\'' | b'"' | b'`' => {
                let quote = bytes[i];
                let escapes = *engine == Engine::ClickHouse
                    || (quote == b'\''
                        && (legacy_strings || (escaped_continuation && gap_newline)))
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
                    b';' if parens == 0 => statement_start = tokens.len(),
                    _ => (),
                }
                i += 1;
            }
        }
    }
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
