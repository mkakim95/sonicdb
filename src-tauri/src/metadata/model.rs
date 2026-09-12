use serde::Serialize;

pub const MAX_CHILDREN: usize = 1_000;
pub const MAX_SEARCH_HITS: usize = 200;
pub const MIN_SEARCH_CHARS: usize = 2;
pub const MAX_SEARCH_CHARS: usize = 128;
pub const MAX_IDENTIFIER_BYTES: usize = 256;
pub const MAX_NODE_ID_BYTES: usize = 1024;
// Identifiers may contain almost anything, so the path separator must be a
// character no real object name uses. A name that still contains it cannot be
// addressed unambiguously and is refused rather than silently hidden.
pub const SEPARATOR: char = '\u{1f}';

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MetadataKind {
    Namespace,
    Table,
    View,
    Column,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NodeId {
    Namespace {
        namespace: String,
    },
    Relation {
        namespace: String,
        relation: String,
    },
    Column {
        namespace: String,
        relation: String,
        column: String,
    },
}

/// What a caller asked to expand, once the parent id has been checked against
/// the level it must address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Expansion {
    Namespaces,
    Relations { namespace: String },
    Columns { namespace: String, relation: String },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataNode {
    pub id: String,
    pub kind: MetadataKind,
    pub name: String,
    pub detail: String,
    pub expandable: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataChildren {
    pub nodes: Vec<MetadataNode>,
    pub truncated: bool,
    pub source: &'static str,
    pub loaded_at_ms: u64,
    /// Set when the cache could not be used and the tree fell back to the
    /// server. The tree still works; the reader should know it is slower.
    pub warning: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataSearchHit {
    pub namespace: String,
    pub object: String,
    pub column: Option<String>,
    pub kind: MetadataKind,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataSearchResult {
    pub hits: Vec<MetadataSearchHit>,
    pub truncated: bool,
}

const UNADDRESSABLE: &str =
    "The server reported an object name NimbleDB cannot address. Use search to reach it.";
const MALFORMED: &str = "Invalid metadata node identifier.";

impl NodeId {
    pub fn encode(&self) -> String {
        match self {
            Self::Namespace { namespace } => format!("n{SEPARATOR}{namespace}"),
            Self::Relation {
                namespace,
                relation,
            } => format!("t{SEPARATOR}{namespace}{SEPARATOR}{relation}"),
            Self::Column {
                namespace,
                relation,
                column,
            } => format!("c{SEPARATOR}{namespace}{SEPARATOR}{relation}{SEPARATOR}{column}"),
        }
    }
    pub fn parse(raw: &str) -> Result<Self, String> {
        if raw.is_empty() || raw.len() > MAX_NODE_ID_BYTES {
            return Err(MALFORMED.into());
        }
        let mut parts = raw.split(SEPARATOR);
        let tag = parts.next().unwrap_or_default();
        let rest: Vec<&str> = parts.collect();
        for part in &rest {
            identifier(part).map_err(|_| MALFORMED.to_string())?;
        }
        // The tag carries the level, so depth is never inferred from the
        // caller's part count alone.
        match (tag, rest.as_slice()) {
            ("n", [namespace]) => Ok(Self::Namespace {
                namespace: (*namespace).into(),
            }),
            ("t", [namespace, relation]) => Ok(Self::Relation {
                namespace: (*namespace).into(),
                relation: (*relation).into(),
            }),
            ("c", [namespace, relation, column]) => Ok(Self::Column {
                namespace: (*namespace).into(),
                relation: (*relation).into(),
                column: (*column).into(),
            }),
            _ => Err(MALFORMED.into()),
        }
    }
}

/// Accept an identifier the server reported, or refuse the whole response.
/// Skipping the offending row instead would hide an object that exists, which
/// is a worse failure in a schema browser than an explicit error.
pub fn identifier(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > MAX_IDENTIFIER_BYTES
        || value.contains(SEPARATOR)
        || value.contains('\0')
    {
        return Err(UNADDRESSABLE.into());
    }
    Ok(())
}

/// Resolve the parent a caller sent into the level it is allowed to expand.
pub fn expansion(parent: Option<&str>) -> Result<Expansion, String> {
    let Some(raw) = parent else {
        return Ok(Expansion::Namespaces);
    };
    match NodeId::parse(raw)? {
        NodeId::Namespace { namespace } => Ok(Expansion::Relations { namespace }),
        NodeId::Relation {
            namespace,
            relation,
        } => Ok(Expansion::Columns {
            namespace,
            relation,
        }),
        NodeId::Column { .. } => Err("A column has no children.".into()),
    }
}

pub fn search_term(raw: &str) -> Result<String, String> {
    let term = raw.trim();
    let length = term.chars().count();
    if !(MIN_SEARCH_CHARS..=MAX_SEARCH_CHARS).contains(&length)
        || term.chars().any(char::is_control)
    {
        return Err(format!(
            "Search for between {MIN_SEARCH_CHARS} and {MAX_SEARCH_CHARS} characters without control characters."
        ));
    }
    Ok(term.into())
}

/// Wrap a search term as a PostgreSQL LIKE pattern. The term is bound as a
/// parameter, so this is not about injection: unescaped wildcards would
/// silently change which objects match.
pub fn like_pattern(term: &str) -> String {
    let mut pattern = String::with_capacity(term.len() + 2);
    pattern.push('%');
    for character in term.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    pattern
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> Vec<NodeId> {
        vec![
            NodeId::Namespace {
                namespace: "public".into(),
            },
            NodeId::Relation {
                namespace: "public".into(),
                relation: "orders".into(),
            },
            NodeId::Column {
                namespace: "wei rd.name".into(),
                relation: "tab\tle".into(),
                column: "id".into(),
            },
        ]
    }

    #[test]
    fn ids_round_trip_through_names_that_contain_punctuation() {
        for id in ids() {
            assert_eq!(NodeId::parse(&id.encode()).unwrap(), id);
        }
    }

    #[test]
    fn parsing_rejects_unknown_levels_and_malformed_paths() {
        let long = format!("n\u{1f}{}", "x".repeat(MAX_NODE_ID_BYTES));
        for raw in [
            "",
            "n",
            "x\u{1f}public",
            "n\u{1f}public\u{1f}orders",
            "t\u{1f}public",
            "t\u{1f}public\u{1f}orders\u{1f}id",
            "c\u{1f}public\u{1f}orders",
            "n\u{1f}",
            "n\u{1f}pub\0lic",
            &long,
        ] {
            assert!(NodeId::parse(raw).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn server_identifiers_that_cannot_be_addressed_are_refused() {
        for value in [
            "",
            "a\u{1f}b",
            "a\0b",
            &"x".repeat(MAX_IDENTIFIER_BYTES + 1),
        ] {
            assert!(identifier(value).is_err(), "accepted {value:?}");
        }
        for value in [
            "public",
            "Ordres",
            "таблица",
            &"x".repeat(MAX_IDENTIFIER_BYTES),
        ] {
            assert!(identifier(value).is_ok(), "rejected {value:?}");
        }
    }

    #[test]
    fn expansion_matches_the_level_the_parent_addresses() {
        assert_eq!(expansion(None).unwrap(), Expansion::Namespaces);
        assert_eq!(
            expansion(Some("n\u{1f}public")).unwrap(),
            Expansion::Relations {
                namespace: "public".into()
            }
        );
        assert_eq!(
            expansion(Some("t\u{1f}public\u{1f}orders")).unwrap(),
            Expansion::Columns {
                namespace: "public".into(),
                relation: "orders".into()
            }
        );
        // A column is a leaf: asking for its children is a caller error, not an
        // empty list, because it means the frontend lost track of the level.
        assert!(expansion(Some("c\u{1f}public\u{1f}orders\u{1f}id")).is_err());
    }

    #[test]
    fn search_terms_are_bounded_and_trimmed() {
        assert_eq!(search_term("  ord  ").unwrap(), "ord");
        assert_eq!(search_term("ор").unwrap(), "ор");
        for raw in [
            "",
            " ",
            "o",
            " o ",
            &"x".repeat(MAX_SEARCH_CHARS + 1),
            "a\0b",
            "a\nb",
        ] {
            assert!(search_term(raw).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn like_patterns_escape_wildcards_so_matching_stays_literal() {
        assert_eq!(like_pattern("ord"), "%ord%");
        assert_eq!(like_pattern("100%"), "%100\\%%");
        assert_eq!(like_pattern("a_b"), "%a\\_b%");
        assert_eq!(like_pattern("back\\slash"), "%back\\\\slash%");
    }
}
