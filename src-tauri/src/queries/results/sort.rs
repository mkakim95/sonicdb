//! In-memory row order for retained, read-only result sets.
use super::{packed::Value, ResultStore};
use std::{
    cmp::Ordering,
    sync::{
        atomic::{AtomicBool, Ordering as AtomicOrdering},
        Arc, Mutex,
    },
};

// Sorts release the store lock while comparing cells. One worker at a time
// caps temporary permutation memory and the number of borrowed result sets.
static SORT_WORKER: Mutex<()> = Mutex::new(());
const RETIRED: &str = "The result changed while sorting. Try again.";

pub fn sort_result(
    store: &Mutex<ResultStore>,
    id: &str,
    set_index: usize,
    column: Option<usize>,
    descending: bool,
) -> Result<(), String> {
    let _worker = SORT_WORKER.lock().unwrap();
    let (generation, rows, width, kind) = {
        let mut store = store.lock().unwrap();
        let entry = store.get(id)?;
        if matches!(entry.status.as_str(), "running" | "cancelling") {
            return Err("Wait for the query to finish before sorting.".into());
        }
        let set = entry.sets.get(set_index).ok_or("Invalid result set.")?;
        let kind = column
            .map(|column| {
                let metadata = set.columns.get(column).ok_or("Invalid sort column.")?;
                Ok::<_, &str>(SortKind::of(&metadata.native_type))
            })
            .transpose()?;
        (entry.generation, set.rows.clone(), set.columns.len(), kind)
    };

    let order = column.zip(kind).map(|(column, kind)| {
        let mut order: Vec<u32> = (0..rows.len() as u32).collect();
        order.sort_unstable_by(|&left, &right| {
            let a = rows[left as usize]
                .get(column, width)
                .expect("retained cell");
            let b = rows[right as usize]
                .get(column, width)
                .expect("retained cell");
            kind.compare(a, b, descending)
                .then_with(|| left.cmp(&right))
        });
        order
    });

    let mut store = store.lock().unwrap();
    let now = store.clock + 1;
    let limit = store.query_limit;
    let global = store.global_limit;
    let total = store.total_bytes();
    let entry = store.get(id)?;
    if entry.generation != generation {
        return Err(RETIRED.into());
    }
    let old_bytes = entry.sets[set_index]
        .order
        .as_ref()
        .map_or(0, |order| order_bytes(order));
    let new_bytes = order.as_ref().map_or(0, order_bytes);
    let bytes = entry.bytes - old_bytes + new_bytes;
    if bytes > limit || total - old_bytes + new_bytes > global {
        return Err("There is no room in the result limits for the sort. Release other results or raise the result limits.".into());
    }
    let entry = store.entries.get_mut(id).ok_or(RETIRED)?;
    entry.sets[set_index].order = order.map(Arc::new);
    entry.bytes = bytes;
    // Retire an in-flight search and make its cache and any loaded export
    // distinguish the new row order, including a return to the original.
    entry.searchable.store(false, AtomicOrdering::Release);
    entry.searchable = Arc::new(AtomicBool::new(true));
    entry.generation = now;
    Ok(())
}

fn order_bytes(order: &Vec<u32>) -> usize {
    order.capacity() * std::mem::size_of::<u32>()
        + std::mem::size_of::<Vec<u32>>()
        + 2 * std::mem::size_of::<usize>()
}

enum SortKind {
    Text,
    Decimal,
    Float,
}

impl SortKind {
    fn of(native: &str) -> Self {
        let mut name = native;
        while let Some(inner) = name
            .strip_prefix("Nullable(")
            .or_else(|| name.strip_prefix("LowCardinality("))
            .and_then(|value| value.strip_suffix(')'))
        {
            name = inner;
        }
        let name = name
            .split('(')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        match name.as_str() {
            "int" | "smallint" | "integer" | "bigint" | "oid" | "numeric" | "decimal"
            | "decimal32" | "decimal64" | "decimal128" | "decimal256" | "int2" | "int4"
            | "int8" | "int16" | "int32" | "int64" | "int128" | "int256" | "uint8" | "uint16"
            | "uint32" | "uint64" | "uint128" | "uint256" => Self::Decimal,
            "float4" | "float8" | "float32" | "float64" | "bfloat16" | "real"
            | "double precision" => Self::Float,
            _ => Self::Text,
        }
    }

    fn compare(&self, a: Value<'_>, b: Value<'_>, descending: bool) -> Ordering {
        let ordering = match (a, b) {
            (Value::Null, Value::Null) => return Ordering::Equal,
            (Value::Null, _) => return Ordering::Greater,
            (_, Value::Null) => return Ordering::Less,
            (Value::Text(a), Value::Text(b)) => match self {
                Self::Text => a.cmp(b),
                Self::Decimal => decimal_cmp(a, b),
                Self::Float => match (float(a), float(b)) {
                    (Some(a), Some(b)) => a.total_cmp(&b),
                    (Some(_), None) => Ordering::Less,
                    (None, Some(_)) => Ordering::Greater,
                    (None, None) => a.cmp(b),
                },
            },
            (Value::Binary(a), Value::Binary(b)) => a.cmp(b),
            (Value::Binary(_), _) => Ordering::Greater,
            (_, Value::Binary(_)) => Ordering::Less,
        };
        if descending {
            ordering.reverse()
        } else {
            ordering
        }
    }
}

fn float(bytes: &[u8]) -> Option<f64> {
    std::str::from_utf8(bytes).ok()?.parse().ok()
}

fn decimal_parts(bytes: &[u8]) -> Option<(bool, &str, &str)> {
    let text = std::str::from_utf8(bytes).ok()?;
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    if unsigned.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    let fraction = fraction.trim_end_matches('0');
    Some((
        text.starts_with('-') && !(whole.is_empty() && fraction.is_empty()),
        whole,
        fraction,
    ))
}

fn decimal_cmp(a: &[u8], b: &[u8]) -> Ordering {
    // PostgreSQL numeric special values sort around the finite values.
    fn class(raw: &[u8]) -> u8 {
        match raw {
            b"-Infinity" => 0,
            b"Infinity" => 2,
            b"NaN" => 3,
            _ => 4,
        }
    }
    match (decimal_parts(a), decimal_parts(b)) {
        (Some((negative_a, whole_a, fraction_a)), Some((negative_b, whole_b, fraction_b))) => {
            let magnitude = whole_a
                .len()
                .cmp(&whole_b.len())
                .then_with(|| whole_a.cmp(whole_b))
                .then_with(|| fraction_a.cmp(fraction_b));
            negative_b.cmp(&negative_a).then(if negative_a {
                magnitude.reverse()
            } else {
                magnitude
            })
        }
        (Some(_), None) => 1.cmp(&class(b)),
        (None, Some(_)) => class(a).cmp(&1),
        (None, None) => class(a).cmp(&class(b)).then_with(|| a.cmp(b)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor, ResultSearch};

    #[test]
    fn sort_keeps_viewport_copy_and_search_in_the_same_order() {
        let mut store = ResultStore::default();
        store.begin("tab", "result").unwrap();
        assert!(store.columns(
            "result",
            vec![ColumnDescriptor {
                name: "id".into(),
                native_type: "UInt64".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "text".into(),
            }]
        ));
        for value in [Cell::Text("10".into()), Cell::Null, Cell::Text("2".into())] {
            assert!(store.row("result", vec![value]));
        }
        store.finish("result", "completed");
        let store = Arc::new(Mutex::new(store));
        let search = ResultSearch::default();
        let find = || {
            search
                .find(&store, search.request(), "result", 0, "2", 0, false)
                .unwrap()
                .unwrap()
                .row
        };
        assert_eq!(find(), 2);
        sort_result(&store, "result", 0, Some(0), false).unwrap();
        assert_eq!(find(), 0);
        {
            let mut store = store.lock().unwrap();
            let view = store.viewport("result", 0, 0, 3, 0, 1).unwrap();
            assert_eq!(view.rows[0][0].text, "2");
            assert_eq!(view.rows[1][0].text, "10");
            assert!(view.rows[2][0].is_null);
            assert_eq!(
                store.copy_range("result", 0, 0, 1, 0, 1).unwrap()[0][0].data,
                "2"
            );
        }
        sort_result(&store, "result", 0, Some(0), true).unwrap();
        assert_eq!(find(), 1);
        sort_result(&store, "result", 0, None, false).unwrap();
        assert_eq!(find(), 2);
    }

    #[test]
    fn sorted_versioned_rows_keep_their_edit_identity() {
        use crate::queries::results::{RowBuilder, RowVersion};
        let mut store = ResultStore::default();
        store.begin("tab", "rows").unwrap();
        assert!(store.columns_versioned(
            "rows",
            vec![ColumnDescriptor {
                name: "id".into(),
                native_type: "int8".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "text".into(),
            }],
            "node"
        ));
        for value in ["10", "2"] {
            let mut row = RowBuilder::default();
            row.text(value);
            assert!(store.push_row_versioned(
                "rows",
                &row,
                Some(RowVersion {
                    table_oid: "42".into(),
                    xmin: value.into(),
                    ctid: "(0,1)".into(),
                })
            ));
        }
        store.finish("rows", "completed");
        let store = Mutex::new(store);
        sort_result(&store, "rows", 0, Some(0), false).unwrap();
        let mut store = store.lock().unwrap();
        assert_eq!(
            store
                .row_version("rows", "tab", "node", 0)
                .unwrap()
                .unwrap()
                .xmin,
            "2"
        );
        let rows = store.edit_rows("rows", "tab", "node", &[0], &[0]).unwrap();
        assert_eq!(rows[0].version.xmin, "2");
        assert_eq!(rows[0].cells[0].data, "2");
    }

    #[test]
    fn precise_numbers_do_not_round_through_floating_point() {
        assert_eq!(
            decimal_cmp(b"18446744073709551615", b"18446744073709551614"),
            Ordering::Greater
        );
        assert_eq!(decimal_cmp(b"-0.0000021", b"-0.000002"), Ordering::Less);
        assert_eq!(decimal_cmp(b"-0.0", b"0.000"), Ordering::Equal);
    }
}
