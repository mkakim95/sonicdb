use super::*;

#[test]
fn streaming_keeps_the_last_permitted_row_and_publishes_its_limit() {
    let mut store = ResultStore {
        max_rows: 1,
        ..Default::default()
    };
    store.begin("tab", "query").unwrap();
    assert!(store.columns_versioned("query", vec![column()], "table"));
    let mut row = RowBuilder::default();
    row.text("last retained row");
    let version = RowVersion {
        table_oid: "16384".into(),
        xmin: "9".into(),
        ctid: "(0,1)".into(),
    };
    assert!(!store.retain_stream_row("query", &row, Some(Some(version.clone())), "row limit"));
    let progress = store.progress("query").unwrap();
    assert_eq!(progress.status, ResultStatus::Running);
    assert_eq!(progress.row_counts, vec![1]);
    assert_eq!(progress.limit_reason.as_deref(), Some("row limit"));
    assert_eq!(store.entries["query"].sets[0].version_at(0), Some(&version));
}

#[test]
fn detaching_a_result_retires_readers_before_the_packed_rows_are_dropped() {
    let mut store = ResultStore::default();
    store.begin("tab", "query").unwrap();
    assert!(store.columns("query", vec![column()]));
    assert!(store.row("query", vec![Cell::Text("retained".into())]));
    assert!(store.release("query").is_err());
    store.finish("query", "completed");
    let generation = store.export_generation("query").unwrap();
    let rows = store.export_rows("query", generation, 0).unwrap();
    let allocation = Arc::downgrade(&rows.rows);

    let detached = store.release("query").unwrap().unwrap();
    assert!(!store.contains("query"));
    assert_eq!(store.total_bytes(), 0);
    assert!(rows.check_live().is_err());
    drop(rows);
    assert!(allocation.upgrade().is_some());
    drop(detached);
    assert!(allocation.upgrade().is_none());
    assert!(store.release("query").unwrap().is_none());

    store.begin("tab", "query").unwrap();
    store.finish("query", "completed");
    assert_ne!(store.export_generation("query").unwrap(), generation);
}

#[test]
fn progress_during_streaming_has_counts_without_column_metadata_or_cells() {
    let mut store = ResultStore::default();
    store.begin("tab", "query").unwrap();
    assert_eq!(
        store.progress("query").unwrap().row_counts,
        Vec::<usize>::new()
    );
    let mut named = column();
    named.name = "very_private_column_name".into();
    assert!(store.columns("query", vec![named]));
    assert!(store.row("query", vec![Cell::Text("secret cell value".into())]));
    let progress = store.progress("query").unwrap();
    assert_eq!(progress.status, ResultStatus::Running);
    assert_eq!(progress.row_counts, vec![1]);
    assert_eq!(progress.rows_retained, 1);
    let payload = serde_json::to_string(&progress).unwrap();
    assert!(payload.len() < 256);
    assert!(!payload.contains("very_private_column_name"));
    assert!(!payload.contains("secret cell value"));
    store.finish("query", "failed");
    assert_eq!(
        store.progress("query").unwrap().status,
        ResultStatus::Failed
    );
}
#[test]
fn unknown_result_status_never_crosses_the_ipc_boundary() {
    let mut store = ResultStore::default();
    store.begin("tab", "result").unwrap();
    store.finish("result", "unknown-status");
    assert!(store.descriptor("result").is_err());
    assert!(store.progress("result").is_err());
}
#[test]
fn table_versions_are_bound_to_result_owner_source_and_lifetime() {
    let mut store = ResultStore::default();
    store.begin("sql-1", "page-1").unwrap();
    assert!(store.columns_versioned(
        "page-1",
        vec![column()],
        "t\u{1f}db\u{1f}public\u{1f}orders"
    ));
    let mut row = RowBuilder::default();
    row.text("visible");
    let version = RowVersion {
        table_oid: "16384".into(),
        xmin: "9".into(),
        ctid: "(0,1)".into(),
    };
    assert!(store.push_row_versioned("page-1", &row, Some(version.clone())));
    store.finish("page-1", "completed");
    assert_eq!(store.descriptor("page-1").unwrap().sets[0].columns.len(), 1);
    assert_eq!(store.copy_cell("page-1", 0, 0, 0).unwrap().data, "visible");
    assert_eq!(
        store
            .row_version("page-1", "sql-1", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
            .unwrap(),
        Some(version)
    );
    assert!(store
        .row_version("page-1", "sql-2", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
        .is_err());
    assert!(store
        .row_version("page-1", "sql-1", "t\u{1f}db\u{1f}public\u{1f}other", 0)
        .is_err());
    store.release("page-1").unwrap();
    assert!(store
        .row_version("page-1", "sql-1", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
        .is_err());
}
#[test]
fn cancelled_table_result_never_issues_edit_versions() {
    let mut store = ResultStore::default();
    store.begin("sql-1", "page").unwrap();
    assert!(store.columns_versioned("page", vec![column()], "t\u{1f}db\u{1f}public\u{1f}orders"));
    let mut row = RowBuilder::default();
    row.text("visible");
    assert!(store.push_row_versioned(
        "page",
        &row,
        Some(RowVersion {
            table_oid: "16384".into(),
            xmin: "8".into(),
            ctid: "(0,1)".into()
        })
    ));
    store.finish("page", "cancelled");
    assert!(store
        .row_version("page", "sql-1", "t\u{1f}db\u{1f}public\u{1f}orders", 0)
        .is_err());
}
#[test]
fn evicted_table_result_releases_visible_rows_and_versions_together() {
    let mut store = ResultStore {
        global_limit: 4096,
        query_limit: 4096,
        ..Default::default()
    };
    let node = "t\u{1f}db\u{1f}public\u{1f}orders";
    store.begin("one", "old").unwrap();
    assert!(store.columns_versioned("old", vec![column()], node));
    let mut row = RowBuilder::default();
    row.text(&"x".repeat(1600));
    assert!(store.push_row_versioned(
        "old",
        &row,
        Some(RowVersion {
            table_oid: "16384".into(),
            xmin: "8".into(),
            ctid: "(0,1)".into()
        })
    ));
    store.finish("old", "completed");
    store.set_active("old", false).unwrap();
    store.begin("two", "new").unwrap();
    assert!(store.columns("new", vec![column()]));
    assert!(store.row("new", vec![Cell::Text("y".repeat(1600))]));
    let old = store.descriptor("old").unwrap();
    assert_eq!(old.status, ResultStatus::Evicted);
    assert!(old.sets.is_empty());
    assert!(store.row_version("old", "one", node, 0).is_err());
    assert!(store.total_bytes() <= 4096);
}
fn column() -> ColumnDescriptor {
    ColumnDescriptor {
        name: "exact".into(),
        native_type: "UInt64".into(),
        native_type_id: None,
        type_modifier: None,
        nullable: Some(false),
        representation: "textOrBinary".into(),
    }
}
#[test]
fn retains_exact_values_and_null_separately_with_bounded_reads() {
    let mut store = ResultStore::default();
    store.begin("tab", "query").unwrap();
    assert!(store.columns("query", vec![column()]));
    for cell in [
        Cell::Text("18446744073709551615".into()),
        Cell::Null,
        Cell::Text(String::new()),
    ] {
        assert!(store.row("query", vec![cell]));
    }
    let view = store.viewport("query", 0, 0, 3, 0, 1).unwrap();
    assert_eq!(view.rows[0][0].text, "18446744073709551615");
    assert!(view.rows[1][0].is_null);
    assert!(!view.rows[2][0].is_null);
    assert!(store.viewport("query", 0, 0, 201, 0, 1).is_err());
    assert!(store.viewport("query", 0, 0, 1, 0, 65).is_err());
    let exact = store.cell("query", 0, 0, 0, 0, 8).unwrap();
    assert_eq!(exact.data, "18446744");
    assert_eq!(exact.total_bytes, 20);
    assert!(store.cell("query", 0, 0, 0, 0, 65537).is_err());
}
#[test]
fn find_walks_cells_in_row_major_order_ignoring_case_and_wraps() {
    let mut store = ResultStore::default();
    store.begin("tab", "q").unwrap();
    assert!(store.columns("q", vec![column(), column()]));
    for (left, right) in [
        (Cell::Text("Alpha".into()), Cell::Null),
        (Cell::Text("beta".into()), Cell::Text("ALPHABET".into())),
        (Cell::Binary(vec![0xab, 0xcd]), Cell::Text("Straße".into())),
    ] {
        assert!(store.row("q", vec![left, right]));
    }
    let at = |store: &mut ResultStore, term: &str, start: i64, backward: bool| {
        store
            .find("q", 0, term, start, backward)
            .unwrap()
            .map(|found| (found.row, found.column, found.index, found.matches))
    };
    assert_eq!(at(&mut store, "alpha", 0, false), Some((0, 0, 1, 2)));
    assert_eq!(at(&mut store, "alpha", 1, false), Some((1, 1, 2, 2)));
    // Past the last match it starts over; backward from the first, the end.
    assert_eq!(at(&mut store, "alpha", 4, false), Some((0, 0, 1, 2)));
    assert_eq!(at(&mut store, "alpha", -1, true), Some((1, 1, 2, 2)));
    assert_eq!(at(&mut store, "alpha", 2, true), Some((0, 0, 1, 2)));
    // NULL is not the text "null"; binary is searched as drawn, in hex.
    assert_eq!(at(&mut store, "null", 0, false), None);
    assert_eq!(at(&mut store, "BCD", 0, false), Some((2, 0, 1, 1)));
    // A needle outside ASCII is folded as Unicode.
    assert_eq!(at(&mut store, "STRASSE", 0, false), None);
    assert_eq!(at(&mut store, "STRAßE", 0, false), Some((2, 1, 1, 1)));
    assert!(store.find("q", 0, "", 0, false).is_err());
    assert!(store.find("q", 1, "a", 0, false).is_err());
}
#[test]
fn accounting_eviction_retention_and_cleanup() {
    let mut store = ResultStore {
        global_limit: 4096,
        query_limit: 4096,
        ..Default::default()
    };
    store.begin("one", "a").unwrap();
    store.columns("a", vec![column()]);
    assert!(store.row("a", vec![Cell::Text("x".repeat(1600))]));
    store.finish("a", "completed");
    store.set_active("a", false).unwrap();
    store.begin("two", "b").unwrap();
    store.columns("b", vec![column()]);
    assert!(store.row("b", vec![Cell::Text("y".repeat(1600))]));
    assert_eq!(store.descriptor("a").unwrap().status, ResultStatus::Evicted);
    assert!(store.total_bytes() <= 4096);
    store.begin("two", "c").unwrap();
    assert!(store.descriptor("b").is_ok());
    store.close("one");
    store.close("two");
    assert_eq!(store.total_bytes(), 0);
}
#[test]
fn a_new_submission_does_not_delete_previous_results_from_its_tab() {
    let mut store = ResultStore::default();
    store.begin("tab", "first").unwrap();
    store.columns("first", vec![column()]);
    store.row("first", vec![Cell::Text("one".into())]);
    store.finish("first", "completed");
    store.begin("tab", "second").unwrap();
    assert_eq!(store.descriptor("first").unwrap().sets[0].row_count, 1);
    store.close("tab");
    assert!(store.descriptor("first").is_err());
    assert!(store.descriptor("second").is_err());
}
#[test]
fn decoded_overhead_and_active_results_enforce_limits() {
    let mut store = ResultStore {
        global_limit: 4096,
        query_limit: 2048,
        ..Default::default()
    };
    store.begin("t", "q").unwrap();
    store.columns("q", vec![column()]);
    let mut count = 0;
    while store.row("q", vec![Cell::Null]) {
        count += 1;
        assert!(count < 100);
    }
    assert!(store.total_bytes() <= 2048);
    assert!(store.descriptor("q").unwrap().limit_reason.is_some());
}

#[test]
fn empty_results_are_budgeted_and_duplicate_ids_cannot_replace_another_owner() {
    let mut s = ResultStore {
        global_limit: 1024,
        query_limit: 1024,
        ..Default::default()
    };
    s.begin("one", "a").unwrap();
    assert!(s.begin("two", "b").is_err());
    assert!(s.total_bytes() <= 1024);
    assert!(s.begin("two", "a").is_err());
    assert!(s.descriptor("a").is_ok());
}
