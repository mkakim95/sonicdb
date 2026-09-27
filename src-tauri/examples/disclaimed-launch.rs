//! Spawns a program as its own macOS *responsibility* root.
//!
//! LaunchServices gives every application it starts its own responsibility
//! root, which is what makes the kernel attribute WebKit XPC services back to
//! that application. A program spawned directly from a shell or from Node
//! instead inherits its parent's root, and so do its WebKit services, so they
//! can no longer be told apart from any other process under the same root.
//!
//! The startup harness needs the launch relationship a real user gets without
//! paying LaunchServices' variable latency inside the measured interval, so it
//! spawns through this launcher. Exit status is forwarded unchanged.
//!
//! This is an example rather than a `bin` target on purpose: the Tauri bundler
//! copies every `bin` of the package into the shipped `.app`, and a benchmark
//! tool has no business inside the application users install.

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("disclaimed-launch is only meaningful on macOS");
    std::process::exit(64);
}

#[cfg(target_os = "macos")]
fn main() {
    let mut arguments = std::env::args_os().skip(1);
    let Some(program) = arguments.next() else {
        eprintln!("usage: disclaimed-launch <program> [arguments...]");
        std::process::exit(64);
    };
    let arguments: Vec<std::ffi::OsString> = arguments.collect();
    match macos::spawn_disclaimed(&program, &arguments) {
        Ok(status) => std::process::exit(status),
        Err(error) => {
            eprintln!("disclaimed-launch failed: {error}");
            std::process::exit(70);
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_int, c_void, CString, OsStr, OsString};
    use std::os::unix::ffi::OsStrExt;

    type SpawnAttributes = *mut c_void;

    unsafe extern "C" {
        static environ: *const *const c_char;
        fn posix_spawnattr_init(attributes: *mut SpawnAttributes) -> c_int;
        fn posix_spawnattr_destroy(attributes: *mut SpawnAttributes) -> c_int;
        fn posix_spawn(
            pid: *mut c_int,
            path: *const c_char,
            file_actions: *const c_void,
            attributes: *const SpawnAttributes,
            argv: *const *const c_char,
            envp: *const *const c_char,
        ) -> c_int;
        fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
        /// Private libsystem call that also backs `posix_spawn` disclaiming in
        /// browsers; absence must fail loudly rather than spawn attached.
        fn responsibility_spawnattrs_setdisclaim(
            attributes: *mut SpawnAttributes,
            disclaim: c_int,
        ) -> c_int;
    }

    fn as_c_string(value: &OsStr) -> Result<CString, String> {
        CString::new(value.as_bytes()).map_err(|_| "arguments must not contain NUL".to_string())
    }

    pub fn spawn_disclaimed(program: &OsStr, arguments: &[OsString]) -> Result<i32, String> {
        let program_c = as_c_string(program)?;
        let mut argv_owned = vec![program_c.clone()];
        for argument in arguments {
            argv_owned.push(as_c_string(argument)?);
        }
        let mut argv: Vec<*const c_char> = argv_owned.iter().map(|value| value.as_ptr()).collect();
        argv.push(std::ptr::null());

        let mut attributes: SpawnAttributes = std::ptr::null_mut();
        let result = unsafe { posix_spawnattr_init(&mut attributes) };
        if result != 0 {
            return Err(format!("posix_spawnattr_init failed with {result}"));
        }
        let spawn_result = (|| {
            let result = unsafe { responsibility_spawnattrs_setdisclaim(&mut attributes, 1) };
            if result != 0 {
                return Err(format!(
                    "responsibility_spawnattrs_setdisclaim failed with {result}"
                ));
            }
            let mut child: c_int = 0;
            let result = unsafe {
                posix_spawn(
                    &mut child,
                    program_c.as_ptr(),
                    std::ptr::null(),
                    &attributes,
                    argv.as_ptr(),
                    environ,
                )
            };
            if result != 0 {
                return Err(format!("posix_spawn failed with {result}"));
            }
            Ok(child)
        })();
        unsafe { posix_spawnattr_destroy(&mut attributes) };
        let child = spawn_result?;

        let mut status: c_int = 0;
        loop {
            let waited = unsafe { waitpid(child, &mut status, 0) };
            if waited == child {
                break;
            }
            if waited < 0
                && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
            {
                return Err("waitpid failed".into());
            }
        }
        Ok(exit_status(status))
    }

    /// Mirrors the shell convention so a killed child is never reported as a
    /// clean exit.
    fn exit_status(status: c_int) -> i32 {
        let terminating_signal = status & 0x7f;
        if terminating_signal == 0 {
            (status >> 8) & 0xff
        } else {
            128 + terminating_signal
        }
    }
}
