use super::*;
fn col() -> ColumnDescriptor {
    ColumnDescriptor {
        name: "v".into(),
        native_type: "String".into(),
        native_type_id: None,
        type_modifier: None,
        nullable: None,
        representation: "textOrBinary".into(),
    }
}
#[test]
fn two_dimensional_reads_handle_wide_results_and_utf8_binary_exact_cells() {
    let mut store = ResultStore::default();
    store.begin("t", "q").unwrap();
    assert!(store.columns("q", vec![col(); 1000]));
    assert!(store.row(
        "q",
        (0..1000)
            .map(|i| if i == 999 {
                Cell::Text("🙂".repeat(400))
            } else if i == 998 {
                Cell::Binary(vec![0, 255, 128, 1])
            } else {
                Cell::Text(i.to_string())
            })
            .collect()
    ));
    let view = store.viewport("q", 0, 0, 1, 950, 50).unwrap();
    assert_eq!(view.rows[0].len(), 50);
    assert_eq!(view.rows[0][0].text, "950");
    assert!(view.rows[0][49].truncated);
    assert_eq!(view.rows[0][49].text.len(), 1024);
    let cell = store.cell("q", 0, 0, 999, 1024, 65536).unwrap();
    assert_eq!(cell.data.len(), 576);
    assert_eq!(cell.total_bytes, 1600);
    assert_eq!(cell.next_offset, 1600);
    assert!(store.cell("q", 0, 0, 999, 1, 8).is_err());
    let cell = store.cell("q", 0, 0, 998, 1, 2).unwrap();
    assert_eq!(cell.encoding, CellEncoding::Hex);
    assert_eq!(cell.data, "ff80");
    assert_eq!(cell.next_offset, 3);
}
#[test]
fn active_completed_result_is_preserved_and_runtime_limits_validate() {
    let mut store = ResultStore {
        global_limit: 4096,
        query_limit: 4096,
        ..Default::default()
    };
    store.begin("one", "a").unwrap();
    store.columns("a", vec![col()]);
    assert!(store.row("a", vec![Cell::Text("x".repeat(1600))]));
    store.finish("a", "completed");
    store.set_active("a", true).unwrap();
    store.begin("two", "b").unwrap();
    store.columns("b", vec![col()]);
    assert!(!store.row("b", vec![Cell::Text("y".repeat(1600))]));
    assert_eq!(
        store.descriptor("a").unwrap().status,
        ResultStatus::Completed
    );
    assert!(store
        .set_limits(ResultLimits {
            max_rows: 0,
            query_bytes: 1024,
            global_bytes: 1024
        })
        .is_err());
    assert!(store
        .set_limits(ResultLimits {
            max_rows: 1,
            query_bytes: 1024,
            global_bytes: 1024
        })
        .is_err());
    assert!(store.release("b").is_err());
    store.finish("b", "truncated");
    store.release("b").unwrap();
    assert!(store.descriptor("b").is_err());
}
