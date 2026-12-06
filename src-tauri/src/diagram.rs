use crate::queries::export::{choose_destination, ExportStatus};
use std::io::Write;

#[tauri::command]
pub async fn export_er_diagram(
    app: tauri::AppHandle,
    schema: String,
    format: String,
    contents: Vec<u8>,
) -> Result<ExportStatus, String> {
    if !matches!(format.as_str(), "png" | "svg" | "mmd" | "puml")
        || contents.is_empty()
        || contents.len() > 16 * 1024 * 1024
    {
        return Err(
            "The diagram export is empty, too large, or uses an unsupported format.".into(),
        );
    }
    let schema: String = schema
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .take(80)
        .collect();
    let filename = format!("{}-er-diagram.{format}", schema.trim_matches(['.', ' ']));
    let Some(path) = choose_destination(&app, &filename).await? else {
        return Ok(ExportStatus::Cancelled);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let parent = path.parent().ok_or("Choose a local export destination.")?;
        let mut file = tempfile::NamedTempFile::new_in(parent)
            .map_err(|_| "Could not create the diagram export at the selected destination.")?;
        file.write_all(&contents)
            .and_then(|()| file.as_file().sync_all())
            .map_err(|_| "Could not write the diagram export.")?;
        file.persist(path)
            .map_err(|_| "Could not replace the selected diagram export destination.")?;
        Ok(ExportStatus::Saved)
    })
    .await
    .map_err(|_| "The diagram export could not finish.".to_string())?
}
