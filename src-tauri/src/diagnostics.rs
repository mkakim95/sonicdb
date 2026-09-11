use serde::Serialize;
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const UNSET_MILESTONE: u64 = u64::MAX;

#[cfg(target_os = "macos")]
const MACH_TASK_BASIC_INFO_FLAVOR: i32 = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StartupMilestones {
    pub window_shown_ms: Option<u64>,
    pub editor_ready_ms: Option<u64>,
}

pub struct StartupLifecycle {
    native_main_started_at: Instant,
    native_started_at_unix_ms: u64,
    benchmark_launched_at_unix_ms: Option<u64>,
    window_shown_ms: AtomicU64,
    editor_ready_ms: AtomicU64,
}

impl StartupLifecycle {
    #[cfg(test)]
    pub fn new(native_main_started_at: Instant) -> Self {
        Self::new_with_wall_clock(
            native_main_started_at,
            unix_time_ms(SystemTime::now()),
            benchmark_launched_at_unix_ms(),
        )
    }

    pub fn new_with_wall_clock(
        native_main_started_at: Instant,
        native_started_at_unix_ms: u64,
        benchmark_launched_at_unix_ms: Option<u64>,
    ) -> Self {
        Self {
            native_main_started_at,
            native_started_at_unix_ms,
            benchmark_launched_at_unix_ms,
            window_shown_ms: AtomicU64::new(UNSET_MILESTONE),
            editor_ready_ms: AtomicU64::new(UNSET_MILESTONE),
        }
    }

    pub fn mark_window_shown(&self, observed_at: Instant) -> u64 {
        self.mark_once(&self.window_shown_ms, observed_at)
    }

    pub fn mark_editor_ready(&self, observed_at: Instant) -> u64 {
        self.mark_once(&self.editor_ready_ms, observed_at)
    }

    pub fn milestones(&self) -> StartupMilestones {
        StartupMilestones {
            window_shown_ms: milestone_value(&self.window_shown_ms),
            editor_ready_ms: milestone_value(&self.editor_ready_ms),
        }
    }

    pub fn elapsed_ms(&self, observed_at: Instant) -> u64 {
        duration_ms(observed_at.saturating_duration_since(self.native_main_started_at))
    }

    pub fn coordinates(&self) -> StartupCoordinates {
        let milestones = self.milestones();
        let window_shown_at_unix_ms = milestones
            .window_shown_ms
            .and_then(|elapsed| self.native_started_at_unix_ms.checked_add(elapsed));
        let editor_ready_at_unix_ms = milestones
            .editor_ready_ms
            .and_then(|elapsed| self.native_started_at_unix_ms.checked_add(elapsed));
        StartupCoordinates {
            native_started_at_unix_ms: self.native_started_at_unix_ms,
            window_shown_at_unix_ms,
            editor_ready_at_unix_ms,
            process_spawn_to_native_main_ms: elapsed_from_external_launch(
                self.benchmark_launched_at_unix_ms,
                Some(self.native_started_at_unix_ms),
            ),
            process_spawn_to_window_shown_ms: elapsed_from_external_launch(
                self.benchmark_launched_at_unix_ms,
                window_shown_at_unix_ms,
            ),
            process_spawn_to_editor_ready_ms: elapsed_from_external_launch(
                self.benchmark_launched_at_unix_ms,
                editor_ready_at_unix_ms,
            ),
        }
    }

    fn mark_once(&self, milestone: &AtomicU64, observed_at: Instant) -> u64 {
        let elapsed_ms = self.elapsed_ms(observed_at);
        match milestone.compare_exchange(
            UNSET_MILESTONE,
            elapsed_ms,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => elapsed_ms,
            Err(existing) => existing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StartupCoordinates {
    pub native_started_at_unix_ms: u64,
    pub window_shown_at_unix_ms: Option<u64>,
    pub editor_ready_at_unix_ms: Option<u64>,
    pub process_spawn_to_native_main_ms: Option<u64>,
    pub process_spawn_to_window_shown_ms: Option<u64>,
    pub process_spawn_to_editor_ready_ms: Option<u64>,
}

fn unix_time_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(duration_ms)
        .unwrap_or(0)
}

fn benchmark_launched_at_unix_ms() -> Option<u64> {
    std::env::var("NIMBLEDB_BENCHMARK_LAUNCHED_AT_UNIX_MS")
        .ok()
        .and_then(|value| value.parse().ok())
}

fn elapsed_from_external_launch(launch_ms: Option<u64>, milestone_ms: Option<u64>) -> Option<u64> {
    milestone_ms?.checked_sub(launch_ms?)
}

fn milestone_value(milestone: &AtomicU64) -> Option<u64> {
    match milestone.load(Ordering::Acquire) {
        UNSET_MILESTONE => None,
        value => Some(value),
    }
}

fn duration_ms(duration: std::time::Duration) -> u64 {
    duration.as_millis().min(u128::from(u64::MAX)) as u64
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagnosticsMode {
    pub diagnostic_enabled: bool,
    pub benchmark_output: Option<PathBuf>,
}

impl DiagnosticsMode {
    pub fn from_environment() -> Self {
        Self::from_env_value(
            std::env::var_os("NIMBLEDB_BENCHMARK_OUTPUT"),
            cfg!(debug_assertions),
        )
    }

    fn from_env_value(value: Option<OsString>, debug_enabled: bool) -> Self {
        let benchmark_output = value.map(PathBuf::from).filter(|path| path.is_absolute());
        Self {
            diagnostic_enabled: debug_enabled || benchmark_output.is_some(),
            benchmark_output,
        }
    }
}

#[derive(Default)]
pub struct CloseGuard {
    exit_allowed: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeTerminationDecision {
    Cancel,
    Proceed,
}

impl CloseGuard {
    pub fn begin_close_request(&self) -> bool {
        !self.exit_allowed()
    }

    pub fn confirm(&self) {
        self.exit_allowed.store(true, Ordering::Release);
    }

    pub fn exit_allowed(&self) -> bool {
        self.exit_allowed.load(Ordering::Acquire)
    }

    pub fn native_termination_decision(&self) -> NativeTerminationDecision {
        if self.exit_allowed() {
            NativeTerminationDecision::Proceed
        } else {
            NativeTerminationDecision::Cancel
        }
    }
}

pub struct DiagnosticsState {
    pub lifecycle: StartupLifecycle,
    pub mode: DiagnosticsMode,
    pub close_guard: CloseGuard,
    pub benchmark_scheduled: AtomicBool,
}

impl DiagnosticsState {
    pub fn new(
        native_main_started_at: Instant,
        native_main_started_wall_clock: SystemTime,
    ) -> Self {
        Self {
            lifecycle: StartupLifecycle::new_with_wall_clock(
                native_main_started_at,
                unix_time_ms(native_main_started_wall_clock),
                benchmark_launched_at_unix_ms(),
            ),
            mode: DiagnosticsMode::from_environment(),
            close_guard: CloseGuard::default(),
            benchmark_scheduled: AtomicBool::new(false),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticSnapshot {
    pub pid: u32,
    pub window_shown_ms: u64,
    pub editor_ready_ms: Option<u64>,
    pub main_rss_bytes: u64,
    pub webview_rss_bytes: Option<u64>,
    pub memory_note: String,
    pub tab_count: u32,
    pub diagnostic_enabled: bool,
    pub native_elapsed_ms: u64,
    pub native_started_at_unix_ms: u64,
    pub window_shown_at_unix_ms: Option<u64>,
    pub editor_ready_at_unix_ms: Option<u64>,
    pub process_spawn_to_native_main_ms: Option<u64>,
    pub process_spawn_to_window_shown_ms: Option<u64>,
    pub process_spawn_to_editor_ready_ms: Option<u64>,
    pub startup_time_origin: &'static str,
    pub platform: &'static str,
    pub architecture: &'static str,
    pub app_version: &'static str,
}

#[derive(Debug)]
pub struct MemorySnapshot {
    pub main_rss_bytes: u64,
    pub webview_rss_bytes: Option<u64>,
    pub note: String,
}

pub fn snapshot_without_memory(state: &DiagnosticsState, tab_count: u32) -> DiagnosticSnapshot {
    build_snapshot(
        state,
        tab_count,
        MemorySnapshot {
            main_rss_bytes: 0,
            webview_rss_bytes: None,
            note: "Diagnostics are disabled in this release build.".into(),
        },
    )
}

pub fn build_snapshot(
    state: &DiagnosticsState,
    tab_count: u32,
    memory: MemorySnapshot,
) -> DiagnosticSnapshot {
    let observed_at = Instant::now();
    let milestones = state.lifecycle.milestones();
    let coordinates = state.lifecycle.coordinates();
    DiagnosticSnapshot {
        pid: std::process::id(),
        window_shown_ms: milestones.window_shown_ms.unwrap_or(0),
        editor_ready_ms: milestones.editor_ready_ms,
        main_rss_bytes: memory.main_rss_bytes,
        webview_rss_bytes: memory.webview_rss_bytes,
        memory_note: memory.note,
        tab_count,
        diagnostic_enabled: state.mode.diagnostic_enabled,
        native_elapsed_ms: state.lifecycle.elapsed_ms(observed_at),
        native_started_at_unix_ms: coordinates.native_started_at_unix_ms,
        window_shown_at_unix_ms: coordinates.window_shown_at_unix_ms,
        editor_ready_at_unix_ms: coordinates.editor_ready_at_unix_ms,
        process_spawn_to_native_main_ms: coordinates.process_spawn_to_native_main_ms,
        process_spawn_to_window_shown_ms: coordinates.process_spawn_to_window_shown_ms,
        process_spawn_to_editor_ready_ms: coordinates.process_spawn_to_editor_ready_ms,
        startup_time_origin:
            "Rust native main entry; measure process-spawn delta with the external harness",
        platform: std::env::consts::OS,
        architecture: std::env::consts::ARCH,
        app_version: env!("CARGO_PKG_VERSION"),
    }
}

pub fn measure_process_memory() -> Result<MemorySnapshot, String> {
    let main_rss_bytes = platform_main_rss_bytes()?;
    Ok(MemorySnapshot {
        main_rss_bytes,
        webview_rss_bytes: None,
        note: platform_memory_note().into(),
    })
}

#[cfg(target_os = "macos")]
fn platform_main_rss_bytes() -> Result<u64, String> {
    type MachPort = u32;
    type MachMsgTypeNumber = u32;
    type KernReturn = i32;

    #[repr(C)]
    #[derive(Default)]
    struct TimeValue {
        seconds: i32,
        microseconds: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct MachTaskBasicInfo64 {
        virtual_size: u64,
        resident_size: u64,
        resident_size_max: u64,
        user_time: TimeValue,
        system_time: TimeValue,
        policy: i32,
        suspend_count: i32,
    }

    const KERN_SUCCESS: KernReturn = 0;

    unsafe extern "C" {
        fn mach_task_self() -> MachPort;
        fn task_info(
            target_task: MachPort,
            flavor: i32,
            task_info_out: *mut i32,
            task_info_out_count: *mut MachMsgTypeNumber,
        ) -> KernReturn;
    }

    let mut info = MachTaskBasicInfo64::default();
    let mut count =
        (std::mem::size_of::<MachTaskBasicInfo64>() / std::mem::size_of::<i32>()) as u32;
    let result = unsafe {
        task_info(
            mach_task_self(),
            MACH_TASK_BASIC_INFO_FLAVOR,
            (&mut info as *mut MachTaskBasicInfo64).cast::<i32>(),
            &mut count,
        )
    };
    if result == KERN_SUCCESS {
        Ok(info.resident_size)
    } else {
        Err(format!("mach task_info failed with status {result}"))
    }
}

#[cfg(target_os = "linux")]
fn platform_main_rss_bytes() -> Result<u64, String> {
    let status = std::fs::read_to_string("/proc/self/status")
        .map_err(|error| format!("failed to read /proc/self/status: {error}"))?;
    let rss_kib = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))
        .and_then(|value| value.split_whitespace().next())
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| "VmRSS is missing from /proc/self/status".to_string())?;
    Ok(rss_kib.saturating_mul(1024))
}

#[cfg(target_os = "windows")]
fn platform_main_rss_bytes() -> Result<u64, String> {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn K32GetProcessMemoryInfo(
            process: *mut c_void,
            counters: *mut ProcessMemoryCounters,
            size: u32,
        ) -> i32;
    }

    let mut counters = ProcessMemoryCounters {
        cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
        ..Default::default()
    };
    let result = unsafe {
        K32GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters,
            std::mem::size_of::<ProcessMemoryCounters>() as u32,
        )
    };
    if result != 0 {
        Ok(counters.working_set_size as u64)
    } else {
        Err("GetProcessMemoryInfo failed".into())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn platform_main_rss_bytes() -> Result<u64, String> {
    Err("RSS measurement is unsupported on this platform".into())
}

#[cfg(target_os = "macos")]
fn platform_memory_note() -> &'static str {
    "mainRssBytes is this Mach task's resident size. WKWebView helper processes are not reliably attributable to one application instance on macOS, so webviewRssBytes is null."
}

#[cfg(target_os = "linux")]
fn platform_memory_note() -> &'static str {
    "mainRssBytes is VmRSS from /proc/self/status. WebKit helper attribution is not sampled, so webviewRssBytes is null."
}

#[cfg(target_os = "windows")]
fn platform_memory_note() -> &'static str {
    "mainRssBytes is the process working set. WebView2 helper attribution is not sampled, so webviewRssBytes is null."
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn platform_memory_note() -> &'static str {
    "Process and WebView RSS measurement is unavailable on this platform."
}

#[cfg(test)]
mod tests {
    use super::{CloseGuard, DiagnosticsMode, NativeTerminationDecision, StartupLifecycle};
    use std::time::{Duration, Instant};

    #[test]
    fn startup_milestones_keep_the_first_observation() {
        let start = Instant::now();
        let lifecycle = StartupLifecycle::new(start);

        assert_eq!(
            lifecycle.mark_window_shown(start + Duration::from_millis(80)),
            80
        );
        assert_eq!(
            lifecycle.mark_window_shown(start + Duration::from_millis(140)),
            80
        );
        assert_eq!(
            lifecycle.mark_editor_ready(start + Duration::from_millis(190)),
            190
        );
        assert_eq!(
            lifecycle.mark_editor_ready(start + Duration::from_millis(250)),
            190
        );

        let milestones = lifecycle.milestones();
        assert_eq!(milestones.window_shown_ms, Some(80));
        assert_eq!(milestones.editor_ready_ms, Some(190));
    }

    #[test]
    fn startup_timestamps_coordinate_with_the_external_harness_clock() {
        let start = Instant::now();
        let lifecycle = StartupLifecycle::new_with_wall_clock(start, 1_000, Some(900));
        lifecycle.mark_window_shown(start + Duration::from_millis(80));
        lifecycle.mark_editor_ready(start + Duration::from_millis(190));

        let coordinates = lifecycle.coordinates();
        assert_eq!(coordinates.native_started_at_unix_ms, 1_000);
        assert_eq!(coordinates.window_shown_at_unix_ms, Some(1_080));
        assert_eq!(coordinates.editor_ready_at_unix_ms, Some(1_190));
        assert_eq!(coordinates.process_spawn_to_native_main_ms, Some(100));
        assert_eq!(coordinates.process_spawn_to_window_shown_ms, Some(180));
        assert_eq!(coordinates.process_spawn_to_editor_ready_ms, Some(290));
    }

    #[test]
    fn release_diagnostics_require_an_absolute_benchmark_output() {
        let disabled = DiagnosticsMode::from_env_value(None, false);
        assert!(!disabled.diagnostic_enabled);
        assert_eq!(disabled.benchmark_output, None);

        let relative = DiagnosticsMode::from_env_value(Some("report.json".into()), false);
        assert!(!relative.diagnostic_enabled);
        assert_eq!(relative.benchmark_output, None);

        let absolute_path = std::env::temp_dir().join("nimbledb-benchmark.json");
        let benchmark =
            DiagnosticsMode::from_env_value(Some(absolute_path.clone().into_os_string()), false);
        assert!(benchmark.diagnostic_enabled);
        assert_eq!(benchmark.benchmark_output, Some(absolute_path));
    }

    #[test]
    fn development_diagnostics_do_not_enable_benchmark_exit_without_a_path() {
        let mode = DiagnosticsMode::from_env_value(None, true);
        assert!(mode.diagnostic_enabled);
        assert_eq!(mode.benchmark_output, None);
    }

    #[test]
    fn close_confirmation_is_idempotent_and_unconfirmed_requests_can_repeat() {
        let guard = CloseGuard::default();
        assert!(!guard.exit_allowed());
        assert_eq!(
            guard.native_termination_decision(),
            NativeTerminationDecision::Cancel
        );
        assert!(guard.begin_close_request());
        assert!(guard.begin_close_request());

        guard.confirm();
        guard.confirm();
        assert!(guard.exit_allowed());
        assert_eq!(
            guard.native_termination_decision(),
            NativeTerminationDecision::Proceed
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn live_main_rss_probe_is_bounded_by_the_os_peak_rss() {
        let memory = super::measure_process_memory().expect("macOS RSS probe should succeed");
        let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
        let result = unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) };
        assert_eq!(result, 0, "getrusage should succeed");
        let peak_rss_bytes = unsafe { usage.assume_init() }.ru_maxrss as u64;
        assert!(peak_rss_bytes > 1024 * 1024);
        assert!(
            memory.main_rss_bytes <= peak_rss_bytes,
            "Mach RSS {} exceeds peak RSS {peak_rss_bytes}",
            memory.main_rss_bytes
        );
        assert_eq!(memory.webview_rss_bytes, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_rss_probe_uses_the_layout_matching_its_flavor() {
        assert_eq!(super::MACH_TASK_BASIC_INFO_FLAVOR, 20);
    }
}
