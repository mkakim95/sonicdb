//! The deliberately narrow SELECT shape eligible for result updates.

use super::sql_scan::{scan, Token};
use crate::connections::model::Engine;

pub(super) struct SimpleSelect {
    pub relation: String,
    pub from: usize,
    pub columns: Option<Vec<String>>,
}

impl SimpleSelect {
    pub fn parse(sql: &str) -> Option<Self> {
        let mut tokens = scan(sql, &Engine::PostgreSql).ok()?;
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
        let relation = path(&tokens[from + 1..], 2, false)?.join(".");
        let Token::Word(word) = tokens[from] else {
            return None;
        };
        Some(Self {
            relation,
            from: word.as_ptr() as usize - sql.as_ptr() as usize,
            columns: (!wildcard).then_some(columns),
        })
    }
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
            "SELECT * FROM accounts WHERE id = 1",
            "SELECT * FROM accounts ORDER BY id",
            "SELECT * FROM accounts LIMIT 10",
            "SELECT * FROM accounts OFFSET 10",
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
