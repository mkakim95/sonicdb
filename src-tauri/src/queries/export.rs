use super::results::ResultStore;
use serde::Serialize;
use std::{
    io::{BufWriter, Write},
    path::Path,
    sync::{Arc, Mutex},
};

// A metadata-only plan. Exact data is read in <=64 KiB source pages. A generation
// check on every page prevents an ID reused by a new query from mixing values.
pub struct ExportPlan {
    id: String,
    generation: u64,
    set: usize,
    headers: Vec<String>,
    rows: usize,
    incomplete: bool,
    result_status: String,
}
impl ExportPlan {
    pub fn new(store: &Arc<Mutex<ResultStore>>, id: &str, set: usize) -> Result<Self, String> {
        let mut store = store.lock().unwrap();
        let generation = store.export_generation(id)?;
        let descriptor = store.descriptor(id)?;
        let selected = descriptor.sets.get(set).ok_or("Invalid result set.")?;
        Ok(Self {
            id: id.into(),
            generation,
            set,
            headers: selected.columns.iter().map(|c| c.name.clone()).collect(),
            rows: selected.row_count,
            incomplete: descriptor.status != "completed" || descriptor.limit_reason.is_some(),
            result_status: descriptor.status,
        })
    }
    pub fn outcome(&self, saved: bool) -> ExportOutcome {
        ExportOutcome {
            status: if saved { "saved" } else { "cancelled" },
            rows_exported: if saved { self.rows } else { 0 },
            incomplete: self.incomplete,
            result_status: self.result_status.clone(),
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOutcome {
    status: &'static str,
    rows_exported: usize,
    incomplete: bool,
    result_status: String,
}
fn quoted_body(writer: &mut impl Write, text: &str) -> std::io::Result<()> {
    // Split borrowed strings, avoiding a second escaped copy even for quotes.
    let mut pieces = text.split('"');
    if let Some(first) = pieces.next() {
        writer.write_all(first.as_bytes())?;
    }
    for piece in pieces {
        writer.write_all(b"\"\"")?;
        writer.write_all(piece.as_bytes())?;
    }
    Ok(())
}
fn stream_csv(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    writer: &mut impl Write,
) -> Result<(), String> {
    let io_error =
        |_| "CSV output could not be written. Check destination access and free space.".to_string();
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    for (i, header) in plan.headers.iter().enumerate() {
        if i > 0 {
            writer.write_all(b",").map_err(io_error)?;
        }
        writer.write_all(b"\"").map_err(io_error)?;
        quoted_body(writer, header).map_err(io_error)?;
        writer.write_all(b"\"").map_err(io_error)?;
    }
    writer.write_all(b"\r\n").map_err(io_error)?;
    for row in 0..plan.rows {
        for column in 0..plan.headers.len() {
            if column > 0 {
                writer.write_all(b",").map_err(io_error)?;
            }
            let mut offset = 0;
            loop {
                let cell = {
                    let mut store = store.lock().unwrap();
                    store.check_export(&plan.id, plan.generation)?;
                    store.cell(&plan.id, plan.set, row, column, offset, 65536)?
                };
                if cell.is_null {
                    writer.write_all(b"\\N").map_err(io_error)?;
                    break;
                }
                if offset == 0 {
                    writer.write_all(b"\"").map_err(io_error)?;
                    if cell.encoding == "hex" {
                        writer.write_all(b"\\x").map_err(io_error)?;
                    }
                }
                quoted_body(writer, &cell.data).map_err(io_error)?;
                if cell.next_offset == cell.total_bytes {
                    writer.write_all(b"\"").map_err(io_error)?;
                    break;
                }
                offset = cell.next_offset;
            }
        }
        writer.write_all(b"\r\n").map_err(io_error)?;
    }
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    Ok(())
}
pub fn save_csv(
    store: &Arc<Mutex<ResultStore>>,
    plan: &ExportPlan,
    path: &Path,
) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid CSV destination.")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)
        .map_err(|_| "Cannot create CSV at the selected destination.")?;
    {
        let mut writer = BufWriter::with_capacity(65536, temporary.as_file_mut());
        stream_csv(store, plan, &mut writer)?;
        writer
            .flush()
            .map_err(|_| "Could not finish writing CSV.")?;
    }
    temporary
        .as_file()
        .sync_all()
        .map_err(|_| "Could not sync CSV output.")?;
    store
        .lock()
        .unwrap()
        .check_export(&plan.id, plan.generation)?;
    temporary
        .persist(path)
        .map_err(|_| "Could not replace the selected CSV destination.")?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub async fn choose_destination(
    app: &tauri::AppHandle,
) -> Result<Option<std::path::PathBuf>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        use objc2_app_kit::NSSavePanel;
        use objc2_foundation::NSString;
        let path = objc2::MainThreadMarker::new().and_then(|main| {
            let panel = NSSavePanel::savePanel(main);
            panel.setNameFieldStringValue(&NSString::from_str("result.csv"));
            // AppKit's OK response is 1. The panel handles replacement confirmation.
            if panel.runModal() != 1 {
                return None;
            }
            panel
                .URL()
                .and_then(|url| url.path())
                .map(|p| std::path::PathBuf::from(p.to_string()))
        });
        let _ = sender.send(path);
    })
    .map_err(|_| "Could not open native Save dialog.")?;
    receiver
        .await
        .map_err(|_| "Native Save dialog was closed unexpectedly.".into())
}
#[cfg(not(target_os = "macos"))]
pub async fn choose_destination(
    _app: &tauri::AppHandle,
) -> Result<Option<std::path::PathBuf>, String> {
    Err("Native CSV Save is currently available on macOS.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor, ResultStore};
    use std::sync::{Arc, Mutex};
    fn source() -> Arc<Mutex<ResultStore>> {
        let mut s = ResultStore::default();
        s.begin("tab", "q").unwrap();
        s.columns(
            "q",
            vec![ColumnDescriptor {
                name: "exact,header".into(),
                native_type: "text".into(),
                native_type_id: None,
                type_modifier: None,
                nullable: None,
                representation: "textOrBinary".into(),
            }],
        );
        for c in [
            Cell::Null,
            Cell::Text(String::new()),
            Cell::Text("\\N".into()),
            Cell::Text("a,\"b\r\n🙂".into()),
            Cell::Binary(vec![0, 255]),
        ] {
            s.row("q", vec![c]);
        }
        s.finish("q", "truncated");
        Arc::new(Mutex::new(s))
    }
    #[test]
    fn csv_streams_exact_null_empty_quoted_unicode_binary_without_rerun() {
        let store = source();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        assert!(plan.incomplete);
        let mut bytes = Vec::new();
        stream_csv(&store, &plan, &mut bytes).unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "\"exact,header\"\r\n\\N\r\n\"\"\r\n\"\\N\"\r\n\"a,\"\"b\r\n🙂\"\r\n\"\\x00ff\"\r\n"
        );
    }
    #[test]
    fn released_or_replaced_result_aborts_and_failed_output_preserves_destination() {
        let store = source();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        store.lock().unwrap().release("q").unwrap();
        store.lock().unwrap().begin("tab", "q").unwrap();
        store.lock().unwrap().finish("q", "completed");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.csv");
        std::fs::write(&path, b"original").unwrap();
        assert!(save_csv(&store, &plan, &path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
    #[test]
    fn writes_do_not_hold_result_mutex_and_release_during_io_aborts() {
        struct ReleasingWriter(Arc<Mutex<ResultStore>>);
        impl std::io::Write for ReleasingWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0
                    .try_lock()
                    .expect("disk IO must not hold global result lock")
                    .release("q")
                    .unwrap();
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let store = source();
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        assert!(stream_csv(&store, &plan, &mut ReleasingWriter(store.clone())).is_err());
    }
}

#[cfg(test)]
mod concurrency_tests {
    use super::*;
    #[test]
    fn only_one_export_can_hold_native_dialog_or_streaming_work() {
        let gate = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let first = ExportGuard::acquire(gate.clone()).unwrap();
        assert!(ExportGuard::acquire(gate.clone()).is_err());
        drop(first);
        assert!(ExportGuard::acquire(gate).is_ok());
    }
}

pub struct ExportGuard(Arc<std::sync::atomic::AtomicBool>);
impl ExportGuard {
    pub fn acquire(busy: Arc<std::sync::atomic::AtomicBool>) -> Result<Self, String> {
        use std::sync::atomic::Ordering;
        busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "Another CSV export is already open or writing.")?;
        Ok(Self(busy))
    }
}
impl Drop for ExportGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(test)]
mod failure_and_paging_tests {
    use super::*;
    use crate::queries::results::{Cell, ColumnDescriptor};
    #[test]
    fn large_unicode_cell_is_streamed_in_bounded_writes_and_disk_failure_propagates() {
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
        let value = "🙂\"\n".repeat(100_000);
        store.row("q", vec![Cell::Text(value.clone())]);
        store.finish("q", "completed");
        let store = Arc::new(Mutex::new(store));
        let plan = ExportPlan::new(&store, "q", 0).unwrap();
        struct BoundedWriter {
            bytes: Vec<u8>,
            fail: bool,
        }
        impl Write for BoundedWriter {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                assert!(bytes.len() <= 131072);
                if self.fail {
                    return Err(std::io::ErrorKind::StorageFull.into());
                }
                self.bytes.extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut writer = BoundedWriter {
            bytes: vec![],
            fail: false,
        };
        stream_csv(&store, &plan, &mut writer).unwrap();
        assert_eq!(
            String::from_utf8(writer.bytes).unwrap(),
            format!("\"v\"\r\n\"{}\"\r\n", value.replace('"', "\"\""))
        );
        assert!(stream_csv(
            &store,
            &plan,
            &mut BoundedWriter {
                bytes: vec![],
                fail: true
            }
        )
        .is_err());
        let dir = tempfile::tempdir().unwrap();
        // Replacing a directory must fail and clean the sibling temporary file.
        let target = dir.path().join("existing-directory");
        std::fs::create_dir(&target).unwrap();
        assert!(save_csv(&store, &plan, &target).is_err());
        assert!(target.is_dir());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
