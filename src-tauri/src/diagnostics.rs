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
    std::env::var("SONICDB_BENCHMARK_LAUNCHED_AT_UNIX_MS")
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
            std::env::var_os("SONICDB_BENCHMARK_OUTPUT"),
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

pub struct DiagnosticsState {
    pub lifecycle: StartupLifecycle,
    pub mode: DiagnosticsMode,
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
            benchmark_scheduled: AtomicBool::new(false),
        }
    }
}

/// One process the operating system attributes to this application instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct HelperProcess {
    pub pid: u32,
    pub name: String,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub rss_bytes: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub footprint_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DiagnosticSnapshot {
    pub pid: u32,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub window_shown_ms: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub editor_ready_ms: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub main_rss_bytes: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub main_footprint_bytes: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub helper_rss_bytes: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub helper_footprint_bytes: Option<u64>,
    pub helper_processes: Option<Vec<HelperProcess>>,
    pub memory_note: String,
    pub tab_count: u32,
    pub diagnostic_enabled: bool,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub native_elapsed_ms: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number"))]
    pub native_started_at_unix_ms: u64,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub window_shown_at_unix_ms: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub editor_ready_at_unix_ms: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub process_spawn_to_native_main_ms: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub process_spawn_to_window_shown_ms: Option<u64>,
    // Serde emits a JSON number; the frontend retains the existing numeric contract.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub process_spawn_to_editor_ready_ms: Option<u64>,
    pub startup_time_origin: &'static str,
    pub platform: &'static str,
    pub architecture: &'static str,
    pub app_version: &'static str,
}

#[derive(Debug)]
pub struct MemorySnapshot {
    pub main_rss_bytes: u64,
    pub main_footprint_bytes: Option<u64>,
    pub helpers: Option<HelperMemory>,
    pub note: String,
}

/// Memory of every process the operating system attributes to this instance,
/// excluding the main process itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelperMemory {
    pub rss_bytes: u64,
    pub footprint_bytes: u64,
    pub processes: Vec<HelperProcess>,
}

impl HelperMemory {
    fn from_processes(processes: Vec<HelperProcess>) -> Self {
        Self {
            rss_bytes: processes.iter().fold(0u64, |total, process| {
                total.saturating_add(process.rss_bytes)
            }),
            footprint_bytes: processes.iter().fold(0u64, |total, process| {
                total.saturating_add(process.footprint_bytes)
            }),
            processes,
        }
    }
}

pub fn snapshot_without_memory(state: &DiagnosticsState, tab_count: u32) -> DiagnosticSnapshot {
    build_snapshot(
        state,
        tab_count,
        MemorySnapshot {
            main_rss_bytes: 0,
            main_footprint_bytes: None,
            helpers: None,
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
        main_footprint_bytes: memory.main_footprint_bytes,
        helper_rss_bytes: memory.helpers.as_ref().map(|helpers| helpers.rss_bytes),
        helper_footprint_bytes: memory
            .helpers
            .as_ref()
            .map(|helpers| helpers.footprint_bytes),
        helper_processes: memory.helpers.map(|helpers| helpers.processes),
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
    let attribution = platform_attributed_memory();
    Ok(MemorySnapshot {
        main_rss_bytes,
        main_footprint_bytes: attribution.main_footprint_bytes,
        helpers: attribution.helpers,
        note: attribution.note,
    })
}

/// Everything the platform can add to the main-process resident size.
struct AttributedMemory {
    main_footprint_bytes: Option<u64>,
    helpers: Option<HelperMemory>,
    note: String,
}

#[cfg(not(target_os = "macos"))]
fn platform_attributed_memory() -> AttributedMemory {
    AttributedMemory {
        main_footprint_bytes: None,
        helpers: None,
        note: platform_memory_note().into(),
    }
}

/// macOS launches WebKit helpers through launchd, so they are siblings of this
/// process rather than children. The kernel still records which process is
/// *responsible* for each of them, which is the same relationship Activity
/// Monitor uses to group helpers under their application.
#[cfg(target_os = "macos")]
mod macos_attribution {
    use super::HelperProcess;
    use std::ffi::{c_char, c_int, c_void, CStr};

    const PROC_ALL_PIDS: u32 = 1;
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4 * 1024;
    /// `rusage_info_v0` is 96 bytes: a 16-byte UUID followed by ten `u64`
    /// counters. Only the two memory counters are read here; the surrounding
    /// layout is asserted by `rusage_v0_layout_matches_the_kernel_abi`.
    const RUSAGE_INFO_V0: c_int = 0;
    const RUSAGE_V0_WORDS: usize = 10;
    const RUSAGE_V0_RESIDENT_SIZE: usize = 6;
    const RUSAGE_V0_PHYS_FOOTPRINT: usize = 7;

    #[repr(C)]
    #[derive(Default)]
    pub struct RusageInfoV0 {
        uuid: [u8; 16],
        counters: [u64; RUSAGE_V0_WORDS],
    }

    unsafe extern "C" {
        fn proc_listpids(kind: u32, typeinfo: u32, buffer: *mut c_void, buffersize: c_int)
            -> c_int;
        fn proc_pidpath(pid: c_int, buffer: *mut c_void, buffersize: u32) -> c_int;
        fn proc_pid_rusage(pid: c_int, flavor: c_int, buffer: *mut c_void) -> c_int;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    /// `responsibility_get_pid_responsible_for_pid` is a private libsystem
    /// symbol. It is resolved at runtime so a future macOS that drops it makes
    /// attribution unavailable instead of breaking the application.
    type ResponsiblePidFn = unsafe extern "C" fn(c_int) -> c_int;

    fn responsible_pid_fn() -> Option<ResponsiblePidFn> {
        // RTLD_DEFAULT searches every image already loaded into the process.
        const RTLD_DEFAULT: *mut c_void = (-2isize) as *mut c_void;
        let symbol = unsafe {
            dlsym(
                RTLD_DEFAULT,
                c"responsibility_get_pid_responsible_for_pid".as_ptr(),
            )
        };
        if symbol.is_null() {
            return None;
        }
        // SAFETY: the symbol resolved above has this signature in libsystem.
        Some(unsafe { std::mem::transmute::<*mut c_void, ResponsiblePidFn>(symbol) })
    }

    fn running_pids() -> Option<Vec<c_int>> {
        let needed_bytes = unsafe { proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
        if needed_bytes <= 0 {
            return None;
        }
        // Processes can start between sizing and reading, so ask for headroom.
        let capacity = needed_bytes as usize / std::mem::size_of::<c_int>() + 256;
        let mut pids = vec![0 as c_int; capacity];
        let written_bytes = unsafe {
            proc_listpids(
                PROC_ALL_PIDS,
                0,
                pids.as_mut_ptr().cast::<c_void>(),
                (capacity * std::mem::size_of::<c_int>()) as c_int,
            )
        };
        if written_bytes <= 0 {
            return None;
        }
        pids.truncate(written_bytes as usize / std::mem::size_of::<c_int>());
        Some(pids)
    }

    fn process_memory(pid: c_int) -> Option<(u64, u64)> {
        let mut usage = RusageInfoV0::default();
        let result = unsafe {
            proc_pid_rusage(
                pid,
                RUSAGE_INFO_V0,
                (&mut usage as *mut RusageInfoV0).cast::<c_void>(),
            )
        };
        if result != 0 {
            return None;
        }
        Some((
            usage.counters[RUSAGE_V0_RESIDENT_SIZE],
            usage.counters[RUSAGE_V0_PHYS_FOOTPRINT],
        ))
    }

    fn executable_path(pid: c_int) -> Option<String> {
        let mut buffer = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
        let length = unsafe {
            proc_pidpath(
                pid,
                buffer.as_mut_ptr().cast::<c_void>(),
                PROC_PIDPATHINFO_MAXSIZE as u32,
            )
        };
        if length <= 0 {
            return None;
        }
        buffer.truncate(length as usize);
        buffer.push(0);
        CStr::from_bytes_until_nul(&buffer)
            .ok()?
            .to_str()
            .ok()
            .map(str::to_owned)
    }

    pub fn main_footprint_bytes() -> Option<u64> {
        process_memory(std::process::id() as c_int).map(|(_, footprint)| footprint)
    }

    #[cfg(test)]
    pub fn self_resident_bytes() -> Option<u64> {
        process_memory(std::process::id() as c_int).map(|(resident, _)| resident)
    }

    /// Every live process the kernel holds this process responsible for, except
    /// this process itself. `None` means the mechanism is unavailable.
    pub fn attributed_helpers() -> Option<Vec<HelperProcess>> {
        let responsible_pid = responsible_pid_fn()?;
        let own_pid = std::process::id() as c_int;
        let mut helpers = Vec::new();
        for pid in running_pids()? {
            if pid <= 0 || pid == own_pid {
                continue;
            }
            if unsafe { responsible_pid(pid) } != own_pid {
                continue;
            }
            // The process may exit between enumeration and sampling.
            let Some((rss_bytes, footprint_bytes)) = process_memory(pid) else {
                continue;
            };
            let path = executable_path(pid);
            let name = path
                .as_deref()
                .and_then(|path| path.rsplit('/').next())
                .unwrap_or("unknown")
                .to_owned();
            helpers.push(HelperProcess {
                pid: pid as u32,
                name,
                rss_bytes,
                footprint_bytes,
            });
        }
        helpers.sort_by_key(|helper| helper.pid);
        Some(helpers)
    }

    /// A running WKWebView always owns a WebContent process. Seeing none means
    /// attribution silently stopped working, which must not be reported as
    /// zero helper memory.
    pub fn contains_web_content(helpers: &[HelperProcess]) -> bool {
        helpers
            .iter()
            .any(|helper| helper.name.contains("WebKit.WebContent"))
    }
}

#[cfg(target_os = "macos")]
fn platform_attributed_memory() -> AttributedMemory {
    let main_footprint_bytes = macos_attribution::main_footprint_bytes();
    match macos_attribution::attributed_helpers() {
        Some(helpers) if macos_attribution::contains_web_content(&helpers) => {
            let helpers = HelperMemory::from_processes(helpers);
            let note = format!(
                "mainRssBytes is this Mach task's resident size. helperRssBytes sums the {} process(es) the macOS responsibility relationship assigns to this instance, including the WKWebView services. Summed RSS counts shared pages such as the dyld cache once per process, so it is an upper bound; footprint values are phys_footprint, the per-process metric Activity Monitor reports.",
                helpers.processes.len()
            );
            AttributedMemory {
                main_footprint_bytes,
                helpers: Some(helpers),
                note,
            }
        }
        Some(_) => AttributedMemory {
            main_footprint_bytes,
            helpers: None,
            note: "mainRssBytes is this Mach task's resident size. No WKWebView WebContent process was attributed to this instance, so helper attribution is reported as unavailable rather than zero.".into(),
        },
        None => AttributedMemory {
            main_footprint_bytes,
            helpers: None,
            note: platform_memory_note().into(),
        },
    }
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
    "mainRssBytes is this Mach task's resident size. The macOS process-responsibility lookup used to attribute WKWebView helpers is unavailable on this system, so helper memory is null."
}

#[cfg(target_os = "linux")]
fn platform_memory_note() -> &'static str {
    "mainRssBytes is VmRSS from /proc/self/status. WebKit helper attribution is not sampled, so helper memory is null."
}

#[cfg(target_os = "windows")]
fn platform_memory_note() -> &'static str {
    "mainRssBytes is the process working set. WebView2 helper attribution is not sampled, so helper memory is null."
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn platform_memory_note() -> &'static str {
    "Process and helper memory measurement is unavailable on this platform."
}

#[cfg(test)]
mod tests {
    use super::{DiagnosticsMode, HelperMemory, HelperProcess, StartupLifecycle};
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

        let absolute_path = std::env::temp_dir().join("sonicdb-benchmark.json");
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
    fn helper_memory_totals_every_attributed_process() {
        let helpers = HelperMemory::from_processes(vec![
            HelperProcess {
                pid: 11,
                name: "com.apple.WebKit.WebContent".into(),
                rss_bytes: 40,
                footprint_bytes: 30,
            },
            HelperProcess {
                pid: 12,
                name: "com.apple.WebKit.Networking".into(),
                rss_bytes: 2,
                footprint_bytes: 1,
            },
        ]);

        assert_eq!(helpers.rss_bytes, 42);
        assert_eq!(helpers.footprint_bytes, 31);
        assert_eq!(helpers.processes.len(), 2);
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
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_rss_probe_uses_the_layout_matching_its_flavor() {
        assert_eq!(super::MACH_TASK_BASIC_INFO_FLAVOR, 20);
    }

    /// The two memory counters are read by index, so a layout change would
    /// silently return an unrelated field. Both are cross-checked against
    /// independent kernel sources for this process.
    #[cfg(target_os = "macos")]
    #[test]
    fn mac_rusage_v0_layout_matches_the_kernel_abi() {
        use super::macos_attribution;

        assert_eq!(std::mem::size_of::<macos_attribution::RusageInfoV0>(), 96);

        let footprint_bytes =
            macos_attribution::main_footprint_bytes().expect("self footprint should be readable");
        let mach_rss_bytes = super::platform_main_rss_bytes().expect("Mach RSS should succeed");
        let resident_bytes = macos_attribution::self_resident_bytes()
            .expect("self resident size should be readable");

        assert!(
            resident_bytes.abs_diff(mach_rss_bytes) < 16 * 1024 * 1024,
            "rusage resident {resident_bytes} disagrees with Mach RSS {mach_rss_bytes}"
        );
        assert!(
            footprint_bytes > 1024 * 1024 && footprint_bytes < 64 * 1024 * 1024 * 1024,
            "implausible phys_footprint {footprint_bytes}"
        );
    }

    /// A `cargo test` process owns no WKWebView, so attribution must report
    /// unavailable rather than a zero total that would pass a memory budget.
    #[cfg(target_os = "macos")]
    #[test]
    fn mac_attribution_reports_unavailable_without_a_web_content_process() {
        use super::macos_attribution;

        let helpers = macos_attribution::attributed_helpers()
            .expect("macOS responsibility lookup should resolve");
        let own_pid = std::process::id();
        assert!(
            helpers.iter().all(|helper| helper.pid != own_pid),
            "the main process must not be counted as its own helper"
        );
        assert!(!macos_attribution::contains_web_content(&helpers));

        let memory = super::measure_process_memory().expect("macOS RSS probe should succeed");
        assert!(memory.helpers.is_none());
        assert!(memory.note.contains("unavailable"));
    }
}
