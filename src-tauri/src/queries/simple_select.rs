//! The deliberately narrow SELECT shape eligible for result updates.

use super::sql_scan::{scan, scan_with_string_mode, Token};
use crate::connections::model::Engine;

pub(super) struct SimpleSelect {
    pub relation: String,
    pub from: usize,
    pub columns: Option<Vec<String>>,
    pub(crate) plain_projection: bool,
    order_positions: Vec<usize>,
}

impl SimpleSelect {
    pub fn parse(sql: &str) -> Option<Self> {
        let mut tokens = scan(sql, &Engine::PostgreSql).ok()?;
        // Ambiguous legacy string boundaries must never make another statement
        // look like part of a single editable SELECT.
        let legacy = scan_with_string_mode(sql, &Engine::PostgreSql, true).ok()?;
        if tokens.len() != legacy.len()
            || !tokens.iter().zip(&legacy).all(|(a, b)| match (a, b) {
                (Token::Word(a), Token::Word(b))
                | (Token::Identifier(a), Token::Identifier(b))
                | (Token::Value(a), Token::Value(b)) => a == b,
                (Token::Symbol(a), Token::Symbol(b)) => a == b,
                _ => false,
            })
        {
            return None;
        }
        if matches!(tokens.last(), Some(Token::Symbol(b';'))) {
            tokens.pop();
        }
        if !tokens.first()?.is_word("SELECT") {
            return None;
        }
        let from = tokens.iter().position(|token| token.is_word("FROM"))?;
        let projection = &tokens[1..from];
        if projection.is_empty() {
            return None;
        }
        let mut wildcard = false;
        let mut columns = Vec::new();
        for item in projection.split(|token| matches!(token, Token::Symbol(b','))) {
            let parts = path(item, 3, true)?;
            if parts.last()? == "*" {
                wildcard = true;
            } else {
                let name = parts.last()?;
                columns.push(name[1..name.len() - 1].replace("\"\"", "\""));
            }
        }
        // Mixing a wildcard with other fields can repeat column names, which
        // the existing edit buffer deliberately addresses by name.
        if wildcard
            && projection
                .iter()
                .any(|token| matches!(token, Token::Symbol(b',')))
        {
            return None;
        }
        let suffix = (from + 1..tokens.len())
            .find(|index| clause(&tokens[*index]).is_some())
            .unwrap_or(tokens.len());
        let relation = path(&tokens[from + 1..suffix], 2, false)?.join(".");
        let order_positions = clauses(&tokens[suffix..])?;
        // LIMIT and OFFSET accept only integers in this parser. WHERE and
        // ORDER BY may evaluate user-defined functions or operators.
        let plain_projection = !tokens[suffix..]
            .iter()
            .any(|token| token.is_word("WHERE") || token.is_word("ORDER"));
        let Token::Word(word) = tokens[from] else {
            return None;
        };
        Some(Self {
            relation,
            from: word.as_ptr() as usize - sql.as_ptr() as usize,
            columns: (!wildcard).then_some(columns),
            plain_projection,
            order_positions,
        })
    }

    pub fn order_fits(&self, visible_columns: usize) -> bool {
        self.order_positions
            .iter()
            .all(|position| *position > 0 && *position <= visible_columns)
    }
}

fn clause(token: &Token<'_>) -> Option<u8> {
    ["WHERE", "ORDER", "LIMIT", "OFFSET"]
        .iter()
        .position(|word| token.is_word(word))
        .map(|i| i as u8)
}

/// Recognize outer clauses only; nested WHERE/ORDER BY belong to their subquery.
fn clauses(tokens: &[Token<'_>]) -> Option<Vec<usize>> {
    if tokens.is_empty() {
        return Some(Vec::new());
    }
    let mut starts = Vec::new();
    let mut depth = 0usize;
    let mut seen = [false; 4];
    for (index, token) in tokens.iter().enumerate() {
        match token {
            Token::Symbol(b';') => return None,
            Token::Symbol(b'(') => depth += 1,
            Token::Symbol(b')') => depth = depth.checked_sub(1)?,
            _ if depth == 0 => {
                if [
                    "JOIN",
                    "GROUP",
                    "HAVING",
                    "UNION",
                    "INTERSECT",
                    "EXCEPT",
                    "FOR",
                    "FETCH",
                    "WINDOW",
                    "INTO",
                    "TABLESAMPLE",
                    "RETURNING",
                    "SELECT",
                    "FROM",
                ]
                .iter()
                .any(|word| token.is_word(word))
                {
                    return None;
                }
                if let Some(kind) = clause(token) {
                    if seen[kind as usize]
                        || (kind == 0 && !starts.is_empty())
                        || (kind == 1 && (seen[2] || seen[3]))
                    {
                        return None;
                    }
                    seen[kind as usize] = true;
                    starts.push((index, kind));
                }
            }
            _ => {}
        }
    }
    if depth != 0 || starts.first()?.0 != 0 {
        return None;
    }
    let mut positions = Vec::new();
    for (at, &(start, kind)) in starts.iter().enumerate() {
        let end = starts.get(at + 1).map_or(tokens.len(), |(start, _)| *start);
        let content = &tokens[start + 1..end];
        if content.is_empty() {
            return None;
        }
        match kind {
            0 => {}
            1 => {
                if !content.first()?.is_word("BY") || content.len() < 2 {
                    return None;
                }
                let mut depth = 0usize;
                let mut begin = 1;
                for index in 1..=content.len() {
                    let boundary = index == content.len()
                        || (depth == 0 && matches!(content[index], Token::Symbol(b',')));
                    if boundary {
                        let item = &content[begin..index];
                        if item.is_empty() {
                            return None;
                        }
                        // PostgreSQL treats a parenthesized integer as an
                        // output position too; appended system fields must not
                        // make an invalid original position valid.
                        if let Some(position) = order_position(item)? {
                            positions.push(position);
                        }
                        begin = index + 1;
                    } else {
                        match content[index] {
                            Token::Symbol(b'(') => depth += 1,
                            Token::Symbol(b')') => depth = depth.checked_sub(1)?,
                            _ => {}
                        }
                    }
                }
            }
            2 | 3 => {
                if kind == 2 && content.len() == 1 && content[0].is_word("ALL") {
                    continue;
                }
                let count = if kind == 3
                    && content
                        .last()
                        .is_some_and(|token| token.is_word("ROW") || token.is_word("ROWS"))
                {
                    &content[..content.len() - 1]
                } else {
                    content
                };
                if count.is_empty()
                    || !count
                        .iter()
                        .all(|token| matches!(token, Token::Symbol(c) if c.is_ascii_digit()))
                {
                    return None;
                }
            }
            _ => unreachable!(),
        }
    }
    Some(positions)
}

/// Parentheses disappear in PostgreSQL's parse tree. PostgreSQL 16 also
/// accepts radix prefixes and separators in the integer output positions.
fn order_position(item: &[Token<'_>]) -> Option<Option<usize>> {
    let modifiers = item
        .iter()
        .position(|token| {
            ["ASC", "DESC", "NULLS", "USING"]
                .iter()
                .any(|word| token.is_word(word))
        })
        .unwrap_or(item.len());
    let mut value = &item[..modifiers];
    while value.len() >= 2
        && matches!(value.first(), Some(Token::Symbol(b'(')))
        && matches!(value.last(), Some(Token::Symbol(b')')))
    {
        value = &value[1..value.len() - 1];
    }
    let mut literal = String::new();
    for token in value {
        match token {
            Token::Symbol(c) if c.is_ascii_digit() => literal.push(*c as char),
            Token::Word(word) => literal.push_str(word),
            _ => return Some(None),
        }
    }
    if !literal.starts_with(|c: char| c.is_ascii_digit()) {
        return Some(None);
    }
    let literal = literal.replace('_', "");
    let (digits, base) = if let Some(digits) = literal
        .strip_prefix("0x")
        .or_else(|| literal.strip_prefix("0X"))
    {
        (digits, 16)
    } else if let Some(digits) = literal
        .strip_prefix("0o")
        .or_else(|| literal.strip_prefix("0O"))
    {
        (digits, 8)
    } else if let Some(digits) = literal
        .strip_prefix("0b")
        .or_else(|| literal.strip_prefix("0B"))
    {
        (digits, 2)
    } else {
        (literal.as_str(), 10)
    };
    // Unknown numeric syntax remains an ordinary read, without rewriting.
    Some(Some(usize::from_str_radix(digits, base).ok()?))
}

fn path(tokens: &[Token<'_>], max_parts: usize, star: bool) -> Option<Vec<String>> {
    if tokens.is_empty() || tokens.len().is_multiple_of(2) || tokens.len() > max_parts * 2 - 1 {
        return None;
    }
    tokens
        .iter()
        .enumerate()
        .map(|(index, token)| {
            if index % 2 == 1 {
                return matches!(token, Token::Symbol(b'.')).then(String::new);
            }
            match token {
                Token::Word(name) if !special_value(name) => {
                    Some(quote(&name.to_ascii_lowercase()))
                }
                Token::Identifier(name) => Some(quote(&name.replace("\"\"", "\""))),
                Token::Symbol(b'*') if star && index + 1 == tokens.len() => Some("*".into()),
                _ => None,
            }
        })
        .collect::<Option<Vec<_>>>()
        .map(|parts| parts.into_iter().step_by(2).collect())
}

fn special_value(name: &str) -> bool {
    [
        "null",
        "true",
        "false",
        "current_date",
        "current_time",
        "current_timestamp",
        "localtime",
        "localtimestamp",
        "current_role",
        "current_user",
        "session_user",
        "user",
        "current_catalog",
        "current_schema",
    ]
    .iter()
    .any(|keyword| name.eq_ignore_ascii_case(keyword))
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simple_select_accepts_filtered_ordered_and_limited_single_table_reads() {
        for sql in [
            "SELECT id, name FROM accounts WHERE status = 'paid' ORDER BY name DESC, id LIMIT 10 OFFSET 2",
            "SELECT * FROM accounts WHERE EXISTS (SELECT 1 FROM other WHERE other.id = accounts.id) ORDER BY id",
            "SELECT * FROM accounts WHERE note = 'GROUP BY; FOR UPDATE' LIMIT ALL",
            "SELECT * FROM accounts OFFSET 2 LIMIT 10",
            "SELECT * FROM accounts ORDER BY lower(name), id LIMIT 10",
            "SELECT * FROM accounts WHERE id IN (1, 2) /* ORDER BY */ LIMIT 10;",
        ] {
            assert!(SimpleSelect::parse(sql).is_some(), "{sql}");
        }
    }

    #[test]
    fn select_order_positions_cannot_address_appended_version_columns() {
        let select =
            SimpleSelect::parse("SELECT id FROM accounts ORDER BY 2 DESC LIMIT 1").unwrap();
        assert!(!select.order_fits(1));
        assert!(select.order_fits(2));
        let select =
            SimpleSelect::parse("SELECT * FROM accounts ORDER BY id, 3 NULLS FIRST").unwrap();
        assert!(!select.order_fits(2));
        assert!(select.order_fits(3));
        let select = SimpleSelect::parse("SELECT id FROM accounts ORDER BY ((2)) DESC").unwrap();
        assert!(!select.order_fits(1));
        for literal in ["0x2", "0o2", "0b10", "0_2", "(0x2)"] {
            let select =
                SimpleSelect::parse(&format!("SELECT id FROM accounts ORDER BY {literal}"))
                    .unwrap();
            assert!(!select.order_fits(1), "{literal}");
        }
    }

    #[test]
    fn simple_select_accepts_only_plain_table_projections() {
        for (sql, relation) in [
            ("SELECT * FROM accounts", "\"accounts\""),
            (
                "select id, name from public.accounts;",
                "\"public\".\"accounts\"",
            ),
            (
                "SELECT accounts.id, accounts.name FROM accounts",
                "\"accounts\"",
            ),
            (
                "SELECT public.accounts.* FROM public.accounts",
                "\"public\".\"accounts\"",
            ),
            (
                "SELECT \"where\", id FROM \"Odd Schema\".\"Accounts\"",
                "\"Odd Schema\".\"Accounts\"",
            ),
            (
                "/* WHERE */ SELECT * -- LIMIT 1\nFROM accounts; -- ORDER BY id",
                "\"accounts\"",
            ),
        ] {
            let parsed = SimpleSelect::parse(sql).unwrap_or_else(|| panic!("{sql}"));
            assert_eq!(parsed.relation, relation, "{sql}");
            assert!(sql[parsed.from..].to_ascii_uppercase().starts_with("FROM"));
        }
    }

    #[test]
    fn simple_select_rejects_clauses_expressions_aliases_and_multiple_statements() {
        for sql in [
            "SELECT * FROM accounts FETCH FIRST 10 ROWS ONLY",
            "SELECT id FROM accounts GROUP BY id",
            "SELECT * FROM accounts FOR UPDATE",
            "SELECT * FROM accounts TABLESAMPLE SYSTEM (1)",
            "SELECT * FROM accounts JOIN users USING (id)",
            "SELECT * FROM accounts, users",
            "SELECT * FROM accounts UNION SELECT * FROM users",
            "SELECT DISTINCT id FROM accounts",
            "SELECT ALL id FROM accounts",
            "SELECT count(*) FROM accounts",
            "SELECT id + 1 FROM accounts",
            "SELECT id::text FROM accounts",
            "SELECT id, NULL FROM accounts",
            "SELECT id, TRUE FROM accounts",
            "SELECT id, current_timestamp FROM accounts",
            "SELECT id AS other FROM accounts",
            "SELECT id other FROM accounts",
            "SELECT * FROM accounts AS a",
            "SELECT * FROM accounts a",
            "SELECT * FROM (SELECT * FROM accounts) a",
            "WITH a AS (SELECT * FROM accounts) SELECT * FROM a",
            "SELECT * INTO copied FROM accounts",
            "SELECT * FROM accounts; SELECT * FROM users",
            "SELECT * FROM accounts;;",
            "SELECT *, id FROM accounts",
            "SELECT * FROM accounts; DROP TABLE users",
            "TABLE accounts",
            "SELECT 1",
            "SELECT * FROM accounts /* unclosed",
            "SELECT * FROM \"unclosed",
        ] {
            assert!(SimpleSelect::parse(sql).is_none(), "{sql}");
        }
    }
}
