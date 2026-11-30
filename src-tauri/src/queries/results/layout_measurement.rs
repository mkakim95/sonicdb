use super::*;
#[cfg(target_os = "macos")]
fn heap_in_use() -> Option<usize> {
    #[repr(C)]
    struct Statistics {
        blocks_in_use: u32,
        size_in_use: usize,
        max_size_in_use: usize,
        size_allocated: usize,
    }
    unsafe extern "C" {
        fn malloc_zone_statistics(zone: *mut std::ffi::c_void, stats: *mut Statistics);
    }
    let mut stats = Statistics {
        blocks_in_use: 0,
        size_in_use: 0,
        max_size_in_use: 0,
        size_allocated: 0,
    };
    // SAFETY: a null zone asks for every zone's totals, written into `stats`.
    unsafe { malloc_zone_statistics(std::ptr::null_mut(), &mut stats) };
    Some(stats.size_in_use)
}
#[cfg(not(target_os = "macos"))]
fn heap_in_use() -> Option<usize> {
    None
}
fn fill(columns: usize, value: impl Fn(usize, usize) -> Option<String>) -> serde_json::Value {
    let before = heap_in_use();
    let mut store = ResultStore::default();
    store.begin("tab", "q").unwrap();
    let descriptors = (0..columns)
        .map(|i| ColumnDescriptor {
            name: format!("c{i}"),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "textOrBinary".into(),
        })
        .collect();
    assert!(store.columns("q", descriptors));
    let mut payload = 0;
    let mut rows = 0;
    while !store.at_row_limit("q") {
        let row: Vec<Cell> = (0..columns)
            .map(|c| match value(rows, c) {
                Some(v) => {
                    payload += v.len();
                    Cell::Text(v)
                }
                None => Cell::Null,
            })
            .collect();
        if !store.row("q", row) {
            break;
        }
        rows += 1;
    }
    let descriptor = store.descriptor("q").unwrap();
    let heap = heap_in_use()
        .zip(before)
        .map(|(after, before)| after.saturating_sub(before));
    let per_row = |bytes: usize| (bytes as f64 / rows.max(1) as f64 * 10.0).round() / 10.0;
    serde_json::json!({
        "rows_retained": descriptor.rows_retained,
        "stopped_by_bytes": descriptor.limit_reason.is_some(),
        "value_bytes_per_row": per_row(payload),
        "accounted_bytes_per_row": per_row(descriptor.retained_bytes),
        "heap_bytes_per_row": heap.map(per_row),
    })
}
#[test]
#[ignore = "measurement; run with --ignored --nocapture"]
fn what_a_retained_row_costs() {
    let report = serde_json::json!({
        "narrow": fill(2, |r, c| Some(if c == 0 { r.to_string() } else { format!("{r:032}") })),
        "mixed_12": fill(12, |r, c| match c % 4 {
            0 => Some((r * 31 + c).to_string()),
            1 => Some(format!("customer {r:011}")),
            2 => Some("2026-09-24 15:05:00+00".into()),
            _ => (r % 5 != 0).then(|| "42".into()),
        }),
        "small_ints_50": fill(50, |r, c| Some(((r + c) % 1000).to_string())),
    });
    println!("{report}");
}
