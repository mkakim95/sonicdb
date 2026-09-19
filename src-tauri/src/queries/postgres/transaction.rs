//! Hints for the one ambiguous PostgreSQL command tag: ROLLBACK can either
//! end a transaction or restore a savepoint. SQL is never split for execution.
//! Unknown lexical forms disable hints; server ReadyForQuery remains final.
use std::collections::VecDeque;

pub(super) fn rollback_hints(sql: &str) -> Option<VecDeque<bool>> {
    let bytes = sql.as_bytes();
    let mut at = 0;
    let mut words = Vec::new();
    let mut hints = VecDeque::new();
    let mut previous = String::new();
    let finish = |words: &mut Vec<String>, hints: &mut VecDeque<bool>| {
        match words.first().map(String::as_str) {
            Some("commit" | "end" | "abort" | "rollback")
                if words.get(1).map(String::as_str) != Some("prepared") =>
            {
                let next = if matches!(
                    words.get(1).map(String::as_str),
                    Some("work" | "transaction")
                ) {
                    2
                } else {
                    1
                };
                hints.push_back(
                    words[0] == "rollback" && words.get(next).map(String::as_str) == Some("to"),
                );
            }
            _ => {}
        }
        words.clear();
    };
    let parsed = (|| {
        while at < bytes.len() {
            match bytes[at] {
                b'-' if bytes.get(at + 1) == Some(&b'-') => {
                    while at < bytes.len() && bytes[at] != b'\n' {
                        at += 1;
                    }
                }
                b'/' if bytes.get(at + 1) == Some(&b'*') => {
                    at += 2;
                    let mut depth = 1;
                    while depth > 0 {
                        match bytes.get(at..at + 2)? {
                            b"/*" => {
                                depth += 1;
                                at += 2;
                            }
                            b"*/" => {
                                depth -= 1;
                                at += 2;
                            }
                            _ => at += 1,
                        }
                    }
                }
                quote @ (b'\'' | b'"') => {
                    let escaped = quote == b'\''
                        && at > 0
                        && matches!(bytes[at - 1], b'e' | b'E')
                        && (at < 2 || !ident(bytes[at - 2]));
                    at += 1;
                    loop {
                        let byte = *bytes.get(at)?;
                        at += 1;
                        if byte == b'\\' && quote == b'\'' {
                            // Plain-string backslashes depend on a session setting.
                            if !escaped {
                                return None;
                            }
                            bytes.get(at)?;
                            at += 1;
                        } else if byte == quote {
                            if bytes.get(at) == Some(&quote) {
                                at += 1;
                            } else {
                                break;
                            }
                        }
                    }
                }
                b'$' => {
                    let start = at;
                    at += 1;
                    if bytes.get(at) != Some(&b'$')
                        && !bytes
                            .get(at)
                            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
                    {
                        continue;
                    }
                    while bytes
                        .get(at)
                        .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                    {
                        at += 1;
                    }
                    if bytes.get(at) != Some(&b'$') {
                        continue;
                    }
                    at += 1;
                    let tag = &bytes[start..at];
                    let end = bytes[at..]
                        .windows(tag.len())
                        .position(|part| part == tag)?;
                    at += end + tag.len();
                }
                b';' => {
                    finish(&mut words, &mut hints);
                    previous.clear();
                    at += 1;
                }
                byte if ident(byte) => {
                    let start = at;
                    while bytes.get(at).is_some_and(|b| ident(*b) || *b == b'$') {
                        at += 1;
                    }
                    let word = sql.get(start..at)?.to_ascii_lowercase();
                    // SQL-standard function bodies contain unquoted semicolons.
                    if previous == "begin" && word == "atomic" {
                        return None;
                    }
                    previous = word.clone();
                    if words.len() < 4 {
                        words.push(word);
                    }
                }
                _ => at += 1,
            }
        }
        finish(&mut words, &mut hints);
        Some(())
    })();
    if parsed.is_some() || !hints.is_empty() {
        Some(hints)
    } else {
        None
    }
}
fn ident(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 128
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_transaction_endings_consume_rollback_hints() {
        let sql = " ; BEGIN; SELECT 'ROLLBACK; COMMIT', $$ROLLBACK;$$, foo$bar; /* nested /* ; */ */ SAVEPOINT a; ROLLBACK WORK TO SAVEPOINT a; COMMIT AND CHAIN; ROLLBACK TRANSACTION AND CHAIN; COMMIT PREPARED 'x';";
        assert_eq!(
            rollback_hints(sql),
            Some(VecDeque::from([true, false, false]))
        );
        assert_eq!(
            rollback_hints("SELECT E'\\\' ; ROLLBACK'; ROLLBACK"),
            Some(VecDeque::from([false]))
        );
    }
    #[test]
    fn preserves_completed_prefix_before_ambiguous_text() {
        assert_eq!(
            rollback_hints(r"ROLLBACK; BEGIN; SELECT 'C:\temp'"),
            Some(VecDeque::from([false]))
        );
    }
    #[test]
    fn ambiguous_text_never_guesses_that_a_rollback_ended_the_block() {
        for sql in [
            "SELECT 'unterminated",
            "SELECT '\\'; ROLLBACK",
            "CREATE FUNCTION f() RETURNS int LANGUAGE SQL BEGIN ATOMIC SELECT 1; END",
            "/* unclosed",
        ] {
            assert!(rollback_hints(sql).is_none(), "{sql}");
        }
    }
}
