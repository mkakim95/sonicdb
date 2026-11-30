use super::*;

#[test]
fn range_copy_keeps_exact_cells_and_rejects_oversized_or_invalid_rectangles() {
    let mut store = ResultStore::default();
    store.begin("t", "q").unwrap();
    store.columns(
        "q",
        vec![
            ColumnDescriptor {
                name: "v".into(),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            };
            3
        ],
    );
    store.row(
        "q",
        vec![
            Cell::Text("🙂".repeat(300)),
            Cell::Null,
            Cell::Binary(vec![0, 255]),
        ],
    );
    store.finish("q", "completed");
    let rows = store.copy_range("q", 0, 0, 1, 0, 3).unwrap();
    assert_eq!(rows[0][0].data, "🙂".repeat(300));
    assert!(rows[0][1].is_null);
    assert_eq!(
        (rows[0][2].data.as_str(), rows[0][2].encoding),
        ("00ff", CellEncoding::Hex)
    );
    assert!(store.copy_range("q", 0, 0, 2, 0, 3).is_err());
    assert!(store.copy_range("q", 0, 0, 0, 0, 3).is_err());
    assert!(store.copy_range("q", 0, 0, 1, 2, 1).is_err());
    assert!(store.copy_range("q", 0, 0, 100_000, 0, 3).is_err());
    store.begin("t", "large").unwrap();
    store.columns(
        "large",
        vec![ColumnDescriptor {
            name: "v".into(),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        }],
    );
    assert!(store.row("large", vec![Cell::Text("x".repeat(1024 * 1024 + 1))]));
    store.finish("large", "completed");
    assert!(store.copy_range("large", 0, 0, 1, 0, 1).is_err());
}
#[test]
fn copy_uses_exact_values_and_limits_encoded_bytes() {
    let mut store = ResultStore::default();
    store.begin("t", "q").unwrap();
    store.columns(
        "q",
        vec![ColumnDescriptor {
            name: "v".into(),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        }],
    );
    store.row("q", vec![Cell::Text("🙂".repeat(1000))]);
    store.row("q", vec![Cell::Binary(vec![255; 524289])]);
    assert_eq!(
        store.copy_cell("q", 0, 0, 0).unwrap().data,
        "🙂".repeat(1000)
    );
    assert!(store.copy_cell("q", 0, 1, 0).is_err());
}

#[test]
fn long_text_rectangle_preserves_previews_for_every_visible_row() {
    let mut store = ResultStore::default();
    store.begin("tab", "q").unwrap();
    let col = ColumnDescriptor {
        name: "v".into(),
        native_type: "text".into(),
        native_type_id: None,
        type_modifier: None,
        nullable: None,
        representation: "textOrBinary".into(),
    };
    store.columns("q", vec![col; 16]);
    for _ in 0..64 {
        assert!(store.row(
            "q",
            (0..16).map(|_| Cell::Text("🙂".repeat(1024))).collect()
        ));
    }
    let view = store.viewport("q", 0, 0, 64, 0, 16).unwrap();
    assert_eq!(view.rows.len(), 64);
    assert!(view
        .rows
        .iter()
        .flatten()
        .all(|c| !c.text.is_empty() && c.truncated && !c.is_null));
    assert!(
        view.rows
            .iter()
            .flatten()
            .map(|c| c.text.len())
            .sum::<usize>()
            <= 256 * 1024
    );
    assert_eq!(view.rows[30][0].text.len(), 256);
    // At a result edge, unused requested rows/columns do not shrink previews.
    let edge = store.viewport("q", 0, 63, 64, 15, 16).unwrap();
    assert_eq!(edge.rows[0][0].text.len(), 1024);
}
