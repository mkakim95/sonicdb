use super::*;
use std::sync::{Arc, Mutex};

fn empty_result() -> ResultStore {
    let mut store = ResultStore::default();
    store.begin("tab", "q").unwrap();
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
    store
}

fn fixture(rows: usize) -> Arc<Mutex<ResultStore>> {
    let mut store = empty_result();
    for i in 0..rows {
        assert!(store.row("q", vec![Cell::Text(format!("Жёлтый {i}"))]));
    }
    store.finish("q", "completed");
    Arc::new(Mutex::new(store))
}

#[test]
fn searching_releases_the_store_and_next_reuses_matches() {
    let store = fixture(3000);
    let service = ResultSearch::default();
    let mut scanned = 0;
    let found = service
        .find_observed(
            &store,
            service.request(),
            "q",
            0,
            "ЖЁЛ",
            0,
            false,
            || {
                scanned += 1;
                let mut guard = store
                    .try_lock()
                    .expect("search must not hold the result store");
                assert_eq!(guard.viewport("q", 0, 0, 1, 0, 1).unwrap().rows.len(), 1);
            },
        )
        .unwrap()
        .unwrap();
    assert!(scanned > 0);
    assert_eq!((found.row, found.index, found.matches), (0, 1, 3000));
    let next = service
        .find_observed(
            &store,
            service.request(),
            "q",
            0,
            "жёл",
            1,
            false,
            || panic!("next match rescanned values"),
        )
        .unwrap()
        .unwrap();
    assert_eq!((next.row, next.index, next.matches), (1, 2, 3000));
    let last = service
        .find(&store, service.request(), "q", 0, "жёл", -1, true)
        .unwrap()
        .unwrap();
    assert_eq!((last.row, last.index, last.matches), (2999, 3000, 3000));
}

#[test]
fn closed_or_replaced_results_cannot_publish_a_search_or_reuse_its_cache() {
    let store = fixture(3000);
    let service = ResultSearch::default();
    let mut once = false;
    let result = service.find_observed(
        &store,
        service.request(),
        "q",
        0,
        "жёл",
        0,
        false,
        || {
            if !once {
                once = true;
                store.lock().unwrap().close("tab");
            }
        },
    );
    assert!(result.is_err());
    assert_eq!(store.lock().unwrap().total_bytes(), 0);
    // Replacing a result in the same store advances its generation.
    let mut guard = store.lock().unwrap();
    guard.begin("tab", "q").unwrap();
    guard.columns(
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
    guard.row("q", vec![Cell::Text("different".into())]);
    guard.finish("q", "completed");
    drop(guard);
    assert!(service
        .find(&store, service.request(), "q", 0, "жёл", 0, false)
        .unwrap()
        .is_none());
}

#[test]
fn indexed_navigation_matches_the_original_scan_across_word_boundaries() {
    let mut original = ResultStore::default();
    original.begin("tab", "q").unwrap();
    let column = ColumnDescriptor {
        name: "v".into(),
        native_type: "text".into(),
        native_type_id: None,
        type_modifier: None,
        nullable: None,
        representation: "textOrBinary".into(),
    };
    original.columns("q", vec![column; 3]);
    for n in 0..137 {
        original.row(
            "q",
            vec![
                if n % 3 == 0 {
                    Cell::Null
                } else {
                    Cell::Text(format!("Alpha ЖЁЛТЫЙ {n}"))
                },
                Cell::Binary(vec![0xab, (n % 256) as u8, 0xff]),
                Cell::Text("ΟΣ Straße İ ς 🙂".into()),
            ],
        );
    }
    original.finish("q", "completed");
    let store = Arc::new(Mutex::new(original));
    let service = ResultSearch::default();
    for term in [
        "alpha",
        "ЖЁЛТЫЙ",
        "жёл",
        "ΟΣ",
        "Σ",
        "STRAßE",
        "i\u{307}",
        "🙂",
        "ab",
        "FF",
        "not-there",
    ] {
        for start in [
            i64::MIN,
            -2,
            -1,
            0,
            1,
            62,
            63,
            64,
            65,
            127,
            128,
            410,
            411,
            9999,
            i64::MAX,
        ] {
            for backward in [false, true] {
                let expected = store
                    .lock()
                    .unwrap()
                    .find("q", 0, term, start, backward)
                    .unwrap();
                let actual = service
                    .find(&store, service.request(), "q", 0, term, start, backward)
                    .unwrap();
                assert_eq!(
                    actual, expected,
                    "term {term} start {start} backward {backward}"
                );
            }
        }
    }
}

#[test]
fn a_search_never_shares_rows_that_are_still_being_appended() {
    let store = fixture(1);
    store.lock().unwrap().begin("tab", "running").unwrap();
    let service = ResultSearch::default();
    assert!(service
        .find(&store, service.request(), "running", 0, "x", 0, false)
        .unwrap_err()
        .contains("finish"));
}

#[test]
fn eviction_retires_an_inflight_snapshot_and_keeps_storage_bounded() {
    let store = fixture(3000);
    let bytes = store.lock().unwrap().total_bytes();
    store
        .lock()
        .unwrap()
        .set_limits(ResultLimits {
            max_rows: 100_000,
            query_bytes: bytes + 512,
            global_bytes: bytes + 512,
        })
        .unwrap();
    let service = ResultSearch::default();
    let mut once = false;
    let result = service.find_observed(
        &store,
        service.request(),
        "q",
        0,
        "жёл",
        0,
        false,
        || {
            if !once {
                once = true;
                let mut guard = store.lock().unwrap();
                guard.begin("other-tab", "other").unwrap();
                assert!(guard.total_bytes() <= bytes + 512);
                assert_eq!(
                    guard.descriptor("q").unwrap().status,
                    super::ResultStatus::Evicted
                );
            }
        },
    );
    assert!(result.is_err());
}

#[test]
fn a_new_search_supersedes_work_between_chunks() {
    let store = fixture(3000);
    let service = ResultSearch::default();
    let mut once = false;
    let result = service.find_observed(
        &store,
        service.request(),
        "q",
        0,
        "жёл",
        0,
        false,
        || {
            if !once {
                once = true;
                service.request();
            }
        },
    );
    assert!(result.is_err());
}

fn store_with_cell(cell: Cell) -> Arc<Mutex<ResultStore>> {
    let mut store = empty_result();
    assert!(store.row("q", vec![cell]));
    store.finish("q", "completed");
    Arc::new(Mutex::new(store))
}

#[test]
fn one_large_result_cell_can_be_superseded_while_it_is_scanned() {
    for (cell, term) in [
        (Cell::Text("Σ\u{301}".repeat(32_768)), "Ж"),
        (Cell::Binary(vec![0xaa; 131_072]), "ab"),
    ] {
        let store = store_with_cell(cell);
        let service = ResultSearch::default();
        let mut checkpoints = 0;
        let result =
            service.find_observed(&store, service.request(), "q", 0, term, 0, false, || {
                checkpoints += 1;
                if checkpoints == 5 {
                    service.request();
                }
            });
        assert!(result.unwrap_err().contains("superseded"));
    }
}

#[test]
fn binary_matches_at_either_nibble_offset() {
    let mut bytes = vec![0xfa; 8_191];
    bytes.extend([0xbc, 0xde, 0xe0]);
    let store = store_with_cell(Cell::Binary(bytes));
    let service = ResultSearch::default();

    for (term, expected) in [
        ("FaBcD", true),
        ("aBcDe", true),
        ("e0", true),
        ("BCD0", false),
        ("0ab", false),
        ("cdé", false),
    ] {
        assert_eq!(
            service
                .find(&store, service.request(), "q", 0, term, 0, false)
                .unwrap()
                .is_some(),
            expected,
            "term {term}"
        );
    }
}

#[test]
fn unicode_search_preserves_final_sigma_and_expansions_across_chunks() {
    // The first sigma is followed by a cased letter beyond a long run of
    // case-ignorable characters. The second instead ends its word.
    let accents = "\u{301}".repeat(16_384);
    let text = format!(
        "{}Жİ🦀 AΣ{accents}B A{accents}Σ{accents}!",
        "x".repeat(8_191)
    );
    let store = store_with_cell(Cell::Text(text));
    let service = ResultSearch::default();
    for (term, expected) in [
        ("Aσ\u{301}", true),
        ("Aς\u{301}", false),
        ("\u{301}ς\u{301}", true),
        ("\u{301}σ\u{301}", false),
        ("xжi\u{307}🦀", true),
    ] {
        assert_eq!(
            service
                .find(&store, service.request(), "q", 0, term, 0, false)
                .unwrap()
                .is_some(),
            expected,
            "term {term}"
        );
    }
}

#[test]
fn cached_zero_matches_and_result_generation_remain_distinct() {
    let store = fixture(2);
    let service = ResultSearch::default();
    assert!(service
        .find(&store, service.request(), "q", 0, "absent", 0, false)
        .unwrap()
        .is_none());
    assert!(service
        .find_observed(
            &store,
            service.request(),
            "q",
            0,
            "absent",
            0,
            false,
            || panic!("cached miss rescanned")
        )
        .unwrap()
        .is_none());
    let mut guard = store.lock().unwrap();
    guard.begin("tab", "q").unwrap();
    guard.columns(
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
    guard.row("q", vec![Cell::Text("absent".into())]);
    guard.finish("q", "completed");
    drop(guard);
    assert_eq!(
        service
            .find(&store, service.request(), "q", 0, "absent", 0, false)
            .unwrap()
            .unwrap()
            .matches,
        1
    );
}
