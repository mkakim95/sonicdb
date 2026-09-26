//! A conservative client-side gate; the database's read-only setting is the
//! second barrier for CTEs, functions and other SQL hidden behind read verbs.

pub(super) const REFUSAL: &str =
    "This connection is read-only. SQL writes and session-setting changes are disabled.";

/// Accept only read statements. This scanner recognizes statement boundaries
/// outside SQL strings, quoted names and comments so a semicolon in a value
/// cannot turn a later write into an unchecked statement.
pub(super) fn allows_sql(sql: &str) -> bool {
    let single = sql.trim().trim_end_matches(';').trim().to_ascii_uppercase();
    if matches!(
        single.as_str(),
        "BEGIN" | "COMMIT" | "ROLLBACK" | "BEGIN READ ONLY"
    ) {
        return true;
    }
    let bytes = sql.as_bytes();
    let mut i = 0;
    let mut first = true;
    let mut saw_statement = false;
    let mut explain = false;
    while i < bytes.len() {
        match bytes[i] {
            b' ' | b'\t' | b'\r' | b'\n' => i += 1,
            b'-' if bytes.get(i + 1) == Some(&b'-') => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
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
                        i += 1;
                    }
                }
                if depth != 0 {
                    return false;
                }
            }
            b'\'' | b'"' => {
                let quote = bytes[i];
                i += 1;
                let start = i;
                let mut closed = false;
                while i < bytes.len() {
                    if bytes[i] == quote {
                        let end = i;
                        i += 1;
                        if bytes.get(i) == Some(&quote) {
                            i += 1;
                        } else {
                            if quote == b'"' && sql[start..end].eq_ignore_ascii_case("set_config") {
                                return false;
                            }
                            closed = true;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                if !closed || first {
                    return false;
                }
            }
            b'$' => {
                let Some(end) = bytes[i + 1..].iter().position(|c| *c == b'$') else {
                    i += 1;
                    continue;
                };
                let tag_end = i + 1 + end;
                if !bytes[i + 1..tag_end]
                    .iter()
                    .all(|c| c.is_ascii_alphanumeric() || *c == b'_')
                {
                    i += 1;
                    continue;
                }
                let marker = &bytes[i..=tag_end];
                i = tag_end + 1;
                let Some(close) = bytes[i..]
                    .windows(marker.len())
                    .position(|window| window == marker)
                else {
                    return false;
                };
                i += close + marker.len();
                if first {
                    return false;
                }
            }
            b';' => {
                first = true;
                explain = false;
                i += 1;
            }
            c if c.is_ascii_alphabetic() || c == b'_' => {
                let start = i;
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let word = sql[start..i].to_ascii_uppercase();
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
                } else if explain && word == "ANALYZE" {
                    return false;
                }
            }
            _ => {
                if first {
                    return false;
                }
                i += 1;
            }
        }
    }
    saw_statement
}
