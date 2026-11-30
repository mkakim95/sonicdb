use super::*;
fn columns(count: usize) -> Vec<ColumnDescriptor> {
    (0..count)
        .map(|i| ColumnDescriptor {
            name: format!("c{i}"),
            native_type: "int4".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        })
        .collect()
}
/// Every kind beside every other, empty ones included, reads back as it was
/// stored: a NULL is not an empty string, and empty binary is not a NULL.
#[test]
fn packed_cells_read_back_exactly_whatever_sits_beside_them() {
    let cells = || {
        vec![
            Cell::Null,
            Cell::Text(String::new()),
            Cell::Binary(Vec::new()),
            Cell::Text("🙂a".into()),
            Cell::Null,
            Cell::Binary(vec![0, 255]),
            Cell::Text("last".into()),
        ]
    };
    let mut store = ResultStore::default();
    store.begin("tab", "q").unwrap();
    assert!(store.columns("q", columns(7)));
    assert!(store.row("q", cells()));
    assert!(store.row("q", cells()));
    let view = store.viewport("q", 0, 1, 1, 0, 7).unwrap();
    let seen: Vec<_> = view.rows[0]
        .iter()
        .map(|c| (c.text.as_str(), c.is_null, c.encoding))
        .collect();
    assert_eq!(
        seen,
        [
            ("", true, CellEncoding::Utf8),
            ("", false, CellEncoding::Utf8),
            ("", false, CellEncoding::Hex),
            ("🙂a", false, CellEncoding::Utf8),
            ("", true, CellEncoding::Utf8),
            ("00ff", false, CellEncoding::Hex),
            ("last", false, CellEncoding::Utf8),
        ]
    );
    let exact = store.cell("q", 0, 1, 3, 4, 1).unwrap();
    assert_eq!((exact.data.as_str(), exact.total_bytes), ("a", 5));
    assert!(store.cell("q", 0, 1, 3, 1, 1).is_err());
    assert_eq!(store.copy_cell("q", 0, 0, 6).unwrap().data, "last");
    assert!(store.cell("q", 0, 0, 7, 0, 1).is_err());
    // A statement with no columns still has rows to count.
    store.begin("tab", "empty").unwrap();
    assert!(store.columns("empty", Vec::new()));
    assert!(store.row("empty", Vec::new()));
    assert_eq!(store.descriptor("empty").unwrap().sets[0].row_count, 1);
}
/// The byte budget is for data. A wide table of small values used to spend
/// it on per-cell bookkeeping and stop at 37,863 of 100,000 rows.
#[test]
fn a_wide_table_of_small_values_retains_every_row_the_row_limit_allows() {
    let mut store = ResultStore::default();
    store.begin("tab", "q").unwrap();
    assert!(store.columns("q", columns(50)));
    let mut rows = 0;
    while !store.at_row_limit("q") {
        let row = (0..50)
            .map(|c| Cell::Text(((rows + c) % 1000).to_string()))
            .collect();
        assert!(store.row("q", row), "stopped after {rows} rows");
        rows += 1;
    }
    let descriptor = store.descriptor("q").unwrap();
    assert_eq!(descriptor.rows_retained, MAX_ROWS);
    assert!(descriptor.retained_bytes <= QUERY_BYTES);
}
