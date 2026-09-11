// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let native_main_started_at = std::time::Instant::now();
    let native_main_started_wall_clock = std::time::SystemTime::now();
    nimbledb_lib::run_with_native_main_start(native_main_started_at, native_main_started_wall_clock)
}
