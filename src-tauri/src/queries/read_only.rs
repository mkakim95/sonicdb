//! A conservative client-side gate; the database's read-only setting is the
//! second barrier for CTEs, functions and other SQL hidden behind read verbs.
use super::sql_scan::{scan, Token};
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
                if word == "SET_CONFIG" {
                    return false;
                }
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
            Token::Identifier(name) if name.eq_ignore_ascii_case("set_config") => return false,
            _ if first => return false,
            _ => (),
        }
    }
    saw_statement
}
