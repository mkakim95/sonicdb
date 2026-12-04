use super::formats::*;
use super::{ExportSink, Progress};
use crate::connections::model::Engine;
use std::{io::Read, sync::Arc};

fn render(
    format: ExportFormat,
    engine: Engine,
    input: &[u8],
    types: Vec<Column>,
) -> Result<Vec<u8>, String> {
    let file = tempfile::NamedTempFile::new().unwrap();
    let mut sink = FormatSink::new(
        file.reopen().unwrap(),
        format,
        engine,
        Some(Target {
            namespace: Some("public".into()),
            table: "a\"b".into(),
        }),
        Arc::new(Progress::default()),
    )?;
    if !types.is_empty() {
        sink.columns(types)?;
    }
    for byte in input {
        sink.write_chunk(&[*byte]).map_err(|e| e.to_string())?;
    }
    sink.finish()?;
    let mut bytes = vec![];
    file.reopen().unwrap().read_to_end(&mut bytes).unwrap();
    Ok(bytes)
}
fn text_column(name: &str) -> Column {
    Column {
        name: name.into(),
        sql_type: "\"pg_catalog\".\"text\"".into(),
        kind: CellKind::Text,
    }
}

fn format_from_wire(format: &str) -> ExportFormat {
    serde_json::from_value(serde_json::json!(format)).expect("supported export format")
}

#[test]
fn formatted_exports_reject_oversized_fields_before_the_record_ends() {
    let file = tempfile::tempfile().unwrap();
    let mut sink = FormatSink::new(
        file,
        ExportFormat::Json,
        Engine::PostgreSql,
        None,
        Arc::new(Progress::default()),
    )
    .unwrap();
    let chunk = [b'a'; 64 * 1024];
    for _ in 0..256 {
        sink.write_chunk(&chunk).unwrap();
    }
    assert!(sink
        .write_chunk(b"a")
        .unwrap_err()
        .to_string()
        .contains("16 MiB"));
}

#[test]
fn full_json_preserves_exact_strings_nulls_and_duplicate_columns() {
    let format = format_from_wire("json");
    assert_eq!(format.extension(), "json");
    let bytes = render(
        format,
        Engine::PostgreSql,
        "v,v,,v_2\n18446744073709551615,\\N,\"\",\"\\N\"\n2,\"a\n\"\"b🙂\",3,4\n".as_bytes(),
        ["v", "v", "", "v_2"].into_iter().map(text_column).collect(),
    )
    .unwrap();
    let rows: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        rows,
        serde_json::json!([
            {"v": "18446744073709551615", "v_2_": null, "_3": "", "v_2": "\\N"},
            {"v": "2", "v_2_": "a\n\"b🙂", "_3": "3", "v_2": "4"}
        ])
    );
}

#[test]
fn ndjson_writes_each_clickhouse_row_as_its_own_json_object() {
    let format = format_from_wire("ndjson");
    assert_eq!(format.extension(), "ndjson");
    let bytes = render(
        format,
        Engine::ClickHouse,
        b"id\tnote\titems\nUInt64\tNullable(String)\tArray(String)\n18446744073709551615\tline one\\nline two\t['a\\nb']\n3\t\\N\t[]\n",
        vec![],
    )
    .unwrap();
    let output = String::from_utf8(bytes).unwrap();
    assert!(output.ends_with('\n'));
    let rows = output
        .lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        vec![
            serde_json::json!({"id": "18446744073709551615", "note": "line one\nline two", "items": "['a\\nb']"}),
            serde_json::json!({"id": "3", "note": null, "items": "[]"}),
        ]
    );
}

#[test]
fn empty_json_and_ndjson_exports_have_valid_format_specific_output() {
    for (format, expected) in [("json", b"[]\n".as_slice()), ("ndjson", b"".as_slice())] {
        for engine in [Engine::PostgreSql, Engine::Redshift, Engine::ClickHouse] {
            let (input, columns) = if engine == Engine::ClickHouse {
                (b"id\nUInt64\n".as_slice(), vec![])
            } else {
                (b"id\n".as_slice(), vec![text_column("id")])
            };
            assert_eq!(
                render(format_from_wire(format), engine, input, columns).unwrap(),
                expected
            );
        }
    }
}

#[test]
fn json_and_ndjson_reject_invalid_utf8_instead_of_altering_data() {
    for format in ["json", "ndjson"] {
        let format = format_from_wire(format);
        for (engine, input, columns) in [
            (
                Engine::PostgreSql,
                b"v\nvalid\n\xFF\n".as_slice(),
                vec![text_column("v")],
            ),
            (
                Engine::ClickHouse,
                b"v\nString\nvalid\n\\xFF\n".as_slice(),
                vec![],
            ),
        ] {
            assert!(render(format, engine, input, columns)
                .unwrap_err()
                .contains("requires UTF-8"));
        }
    }
}

#[test]
fn markdown_preserves_null_empty_literal_null_and_escapes_markup_across_chunks() {
    let out = render(
        ExportFormat::Markdown,
        Engine::PostgreSql,
        b"value\n\\N\n\"\"\n\"\\N\"\n\"a|<b>\n**x**\"\n",
        vec![text_column("value")],
    )
    .unwrap();
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "| value |\n| --- |\n| NULL |\n|  |\n| \\\\N |\n| a\\|&lt;b&gt;<br>\\*\\*x\\*\\* |\n"
    );
}
#[test]
fn sql_quotes_identifiers_and_casts_values_without_losing_precision() {
    let out = render(
        ExportFormat::Sql,
        Engine::PostgreSql,
        b"value\n\"O'Brien\\x\"\n\\N\n",
        vec![text_column("value")],
    )
    .unwrap();
    assert_eq!(String::from_utf8(out).unwrap(), "INSERT INTO \"public\".\"a\"\"b\" (\"value\") VALUES (CAST(E'O''Brien\\\\x' AS \"pg_catalog\".\"text\"));\nINSERT INTO \"public\".\"a\"\"b\" (\"value\") VALUES (NULL);\n");
}
#[test]
fn clickhouse_reads_types_and_distinguishes_quoted_null() {
    let out = render(
        ExportFormat::Sql,
        Engine::ClickHouse,
        b"v\nNullable(String)\n\\N\n\\\\N\n",
        vec![],
    )
    .unwrap();
    let out = String::from_utf8(out).unwrap();
    assert!(out.contains("VALUES (NULL)"));
    assert!(out.contains("CAST('\\\\N', 'Nullable(String)')"));
}
#[test]
fn truncated_csv_and_wrong_column_count_are_errors() {
    for input in [b"v\n\"unfinished".as_slice(), b"v\na,b\n".as_slice()] {
        assert!(render(
            ExportFormat::Markdown,
            Engine::PostgreSql,
            input,
            vec![text_column("v")]
        )
        .is_err());
    }
}
#[test]
fn sql_requires_target_and_unique_nonempty_columns() {
    assert!(ExportOptions {
        format: ExportFormat::Sql,
        target: None
    }
    .validate()
    .is_err());
    assert!(render(
        ExportFormat::Sql,
        Engine::PostgreSql,
        b"v,v\n",
        vec![text_column("v"), text_column("v")]
    )
    .is_err());
}

fn sheet_xml(bytes: &[u8], index: usize) -> String {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    let mut text = String::new();
    zip.by_name(&format!("xl/worksheets/sheet{index}.xml"))
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    text
}
#[test]
fn xlsx_preserves_long_numbers_formula_text_unicode_and_empty_cells() {
    let columns = vec![
        Column {
            name: "id".into(),
            sql_type: "int8".into(),
            kind: CellKind::Integer,
        },
        text_column("text"),
    ];
    let bytes = render(
        ExportFormat::Xlsx,
        Engine::PostgreSql,
        "id,text\n9007199254740993,=SUM(A1)\n42,\"Привет🙂\"\n\\N,\"\"\n\\N,\\N\n".as_bytes(),
        columns,
    )
    .unwrap();
    let xml = sheet_xml(&bytes, 1);
    assert!(xml.contains("<t>9007199254740993</t>"));
    assert!(xml.contains("<v>42</v>"));
    assert!(xml.contains("<t>=SUM(A1)</t>"));
    assert!(!xml.contains("<f>"));
    assert!(xml.contains("Привет🙂"));
    assert!(xml.contains("r=\"B4\""), "empty string must retain a cell");
    assert!(
        xml.contains("r=\"A5\""),
        "trailing all-NULL row must retain a row"
    );
}
#[test]
fn xlsx_rejects_oversized_cells_instead_of_truncating() {
    let csv = format!("v\n{}\n", "x".repeat(32768));
    assert!(render(
        ExportFormat::Xlsx,
        Engine::PostgreSql,
        csv.as_bytes(),
        vec![text_column("v")]
    )
    .unwrap_err()
    .contains("32,767"));
}
#[test]
fn cancelled_export_stops_writing_and_finalizing() {
    for format in [
        ExportFormat::Markdown,
        ExportFormat::Xlsx,
        format_from_wire("json"),
        format_from_wire("ndjson"),
    ] {
        let file = tempfile::NamedTempFile::new().unwrap();
        let progress = Arc::new(Progress::default());
        let mut sink = FormatSink::new(
            file.reopen().unwrap(),
            format,
            Engine::PostgreSql,
            None,
            progress.clone(),
        )
        .unwrap();
        sink.columns(vec![text_column("v")]).unwrap();
        sink.write_chunk(b"v\na\n").unwrap();
        progress.cancel();
        assert!(sink.write_chunk(b"b\n").is_err());
        assert!(sink.finish().is_err());
    }
}
#[test]
fn xlsx_continues_on_a_second_sheet_with_repeated_headers() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let mut sink = FormatSink::new(
        file.reopen().unwrap(),
        ExportFormat::Xlsx,
        Engine::PostgreSql,
        None,
        Arc::new(Progress::default()),
    )
    .unwrap();
    sink.columns(vec![Column {
        name: "n".into(),
        sql_type: "int4".into(),
        kind: CellKind::Integer,
    }])
    .unwrap();
    sink.write_chunk(b"n\n").unwrap();
    for _ in 0..1_048_576 {
        sink.write_chunk(b"1\n").unwrap();
    }
    sink.finish().unwrap();
    assert_eq!(sink.rows(), 1_048_576);
    let mut bytes = vec![];
    file.reopen().unwrap().read_to_end(&mut bytes).unwrap();
    let xml = sheet_xml(&bytes, 2);
    assert!(xml.contains("<t>n</t>"));
    assert!(xml.contains("r=\"A2\"><v>1</v>"));
}

#[test]
fn finalization_keeps_existing_file_on_failure_or_cancel_and_replaces_on_success() {
    for (format, expected) in [
        (
            ExportFormat::Markdown,
            b"| v |\n| --- |\n| a |\n".as_slice(),
        ),
        (
            format_from_wire("json"),
            b"[\n{\"v\":\"a\"}\n]\n".as_slice(),
        ),
        (format_from_wire("ndjson"), b"{\"v\":\"a\"}\n".as_slice()),
    ] {
        for mode in ["truncated", "cancelled", "saved"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(format!("out.{}", format.extension()));
            std::fs::write(&path, b"original").unwrap();
            let temporary = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
            let progress = Arc::new(Progress::default());
            let mut sink = FormatSink::new(
                temporary.reopen().unwrap(),
                format,
                Engine::PostgreSql,
                None,
                progress.clone(),
            )
            .unwrap();
            sink.columns(vec![text_column("v")]).unwrap();
            sink.write_chunk(if mode == "truncated" {
                b"v\n\"unfinished"
            } else {
                b"v\na\n"
            })
            .unwrap();
            if mode == "cancelled" {
                progress.cancel();
            }
            let outcome = super::finish(Box::new(sink), temporary, path.clone(), progress);
            if mode == "truncated" {
                assert!(outcome.is_err());
            } else {
                assert_eq!(serde_json::to_value(outcome.unwrap().status).unwrap(), mode);
            }
            assert_eq!(
                std::fs::read(&path).unwrap(),
                if mode == "saved" {
                    expected
                } else {
                    b"original"
                }
            );
            assert_eq!(
                std::fs::read_dir(dir.path()).unwrap().count(),
                1,
                "partial file leaked"
            );
        }
    }
}
