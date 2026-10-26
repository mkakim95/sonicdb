use std::path::Path;

pub fn is_macos_app_executable(path: &Path) -> bool {
    let Some(macos) = path.parent() else {
        return false;
    };
    let Some(contents) = macos.parent() else {
        return false;
    };
    macos.file_name().is_some_and(|name| name == "MacOS")
        && contents.file_name().is_some_and(|name| name == "Contents")
        && contents
            .parent()
            .and_then(Path::extension)
            .is_some_and(|extension| extension == "app")
}

#[cfg(test)]
mod tests {
    use super::is_macos_app_executable;
    use std::path::Path;

    #[test]
    fn accepts_only_executables_inside_a_macos_app_bundle() {
        assert!(is_macos_app_executable(Path::new(
            "/Applications/SonicDB.app/Contents/MacOS/sonicdb"
        )));
        assert!(is_macos_app_executable(Path::new(
            "/Users/me/Applications/SonicDB.app/Contents/MacOS/sonicdb"
        )));
        for path in [
            "/repo/src-tauri/target/debug/sonicdb",
            "/repo/src-tauri/target/release/sonicdb",
            "/tmp/SonicDB/Contents/MacOS/sonicdb",
            "/Applications/SonicDB.app/sonicdb",
            "/Applications/SonicDB.app/Contents/sonicdb",
        ] {
            assert!(!is_macos_app_executable(Path::new(path)), "{path}");
        }
    }
}
