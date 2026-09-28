use super::*;

const NODE: &str = "t\u{1f}db\u{1f}public\u{1f}accounts";

fn fixture(rows: usize, width: usize, unused: &str) -> ResultStore {
    let mut store = ResultStore::default();
    store.begin("tab", "page").unwrap();
    let columns = (0..width)
        .map(|column| ColumnDescriptor {
            name: format!("c{column}"),
            native_type: "text".into(),
            native_type_id: None,
            type_modifier: None,
            nullable: None,
            representation: "text".into(),
        })
        .collect();
    assert!(store.columns_versioned("page", columns, NODE));
    for index in 0..rows {
        let mut row = RowBuilder::default();
        row.text(&(index + 1).to_string());
        for column in 1..width {
            row.text(if column == 1 { "Name 🙂" } else { unused });
        }
        assert!(store.push_row_versioned(
            "page",
            &row,
            Some(RowVersion {
                table_oid: "16384".into(),
                xmin: (index + 8).to_string(),
                ctid: format!("(0,{})", index + 1),
            })
        ));
    }
    store.finish("page", "completed");
    store
}

#[test]
fn edit_rows_read_only_requested_cells_and_their_versions() {
    let mut store = fixture(2, 3, &"x".repeat(1024 * 1024 + 1));
    let read = store
        .edit_rows("page", "tab", NODE, &[1, 0], &[1, 0])
        .unwrap();
    assert_eq!(read.len(), 2);
    assert_eq!(read[0].row, 1);
    assert_eq!(read[0].cells[0].data, "Name 🙂");
    assert_eq!(read[0].cells[1].data, "2");
    assert_eq!(read[0].version.ctid, "(0,2)");
    assert_eq!(read[1].version.xmin, "8");
}

#[test]
fn edit_rows_enforce_owner_table_status_and_result_lifetime() {
    let mut store = fixture(2, 3, "unused");
    assert!(store.edit_rows("page", "other", NODE, &[0], &[0]).is_err());
    assert!(store.edit_rows("page", "tab", "other", &[0], &[0]).is_err());
    for status in ["running", "failed", "cancelled", "truncated", "evicted"] {
        store.finish("page", status);
        assert!(store.edit_rows("page", "tab", NODE, &[0], &[0]).is_err());
    }
    store.finish("page", "completed");
    store.release("page").unwrap();
    assert!(store.edit_rows("page", "tab", NODE, &[0], &[0]).is_err());
}

#[test]
fn edit_rows_reject_invalid_duplicate_and_unbounded_coordinates() {
    let mut store = fixture(300, 101, "unused");
    for (rows, columns) in [
        (vec![], vec![0]),
        (vec![0], vec![]),
        (vec![300], vec![0]),
        (vec![0], vec![101]),
        (vec![0, 0], vec![0]),
        (vec![0], vec![0, 0]),
        ((0..257).collect(), vec![0]),
        ((0..100).collect(), (0..101).collect()),
    ] {
        assert!(store
            .edit_rows("page", "tab", NODE, &rows, &columns)
            .is_err());
    }
    assert_eq!(
        store
            .edit_rows("page", "tab", NODE, &(0..256).collect::<Vec<_>>(), &[0])
            .unwrap()
            .len(),
        256
    );
}

#[test]
fn edit_rows_limit_exact_values_to_one_mib_per_read() {
    let mut store = fixture(2, 3, &"x".repeat(600_000));
    assert!(store.edit_rows("page", "tab", NODE, &[0], &[2]).is_ok());
    assert!(store
        .edit_rows("page", "tab", NODE, &[0, 1], &[2])
        .unwrap_err()
        .contains("1 MiB"));
}

#[test]
fn edit_rows_refuse_missing_versions_without_returning_partial_rows() {
    let mut store = fixture(1, 3, "unused");
    store.finish("page", "running");
    let mut row = RowBuilder::default();
    for _ in 0..3 {
        row.text("value");
    }
    assert!(store.push_row_versioned("page", &row, None));
    store.finish("page", "completed");
    assert!(store.edit_rows("page", "tab", NODE, &[0, 1], &[0]).is_err());
}

#[test]
fn edit_rows_preserve_nulls_and_charge_binary_hex_bytes() {
    let mut store = fixture(0, 3, "unused");
    store.finish("page", "running");
    let mut row = RowBuilder::default();
    row.text("1");
    row.null();
    row.binary(&vec![0xab; 600_000]);
    assert!(store.push_row_versioned(
        "page",
        &row,
        Some(RowVersion {
            table_oid: "16384".into(),
            xmin: "8".into(),
            ctid: "(0,1)".into(),
        })
    ));
    store.finish("page", "completed");
    let read = store.edit_rows("page", "tab", NODE, &[0], &[1, 0]).unwrap();
    assert!(read[0].cells[0].is_null);
    assert_eq!(read[0].cells[0].encoding, CellEncoding::Utf8);
    assert!(store
        .edit_rows("page", "tab", NODE, &[0], &[2])
        .unwrap_err()
        .contains("1 MiB"));
}
