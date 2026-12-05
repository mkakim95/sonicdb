//! Session Manager port forwarding through the official AWS plugin.
use crate::{aws, connections::model::ConnectionDraft};
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddrV4},
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
};

type Slot = Arc<tokio::sync::Mutex<Option<Arc<Session>>>>;
type Sessions = Mutex<HashMap<(String, String), Slot>>;
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);

fn sessions() -> &'static Sessions {
    static SESSIONS: OnceLock<Sessions> = OnceLock::new();
    SESSIONS.get_or_init(Sessions::default)
}

pub(crate) fn sweep() {
    sessions().lock().unwrap().retain(|_, slot| {
        slot.try_lock().map_or(true, |guard| {
            guard.as_ref().is_some_and(|s| {
                Arc::strong_count(s) > 1 || s.used.lock().unwrap().elapsed() < IDLE_TIMEOUT
            })
        })
    });
}

pub(crate) fn forget(profile: &str) {
    sessions()
        .lock()
        .unwrap()
        .retain(|(id, _), _| id != profile);
}

#[derive(Default)]
struct Pending {
    starts: Vec<tokio::task::JoinHandle<()>>,
    terminations: Vec<tokio::task::JoinHandle<()>>,
}

fn pending() -> &'static Mutex<Pending> {
    static PENDING: OnceLock<Mutex<Pending>> = OnceLock::new();
    PENDING.get_or_init(Mutex::default)
}

static EXITING: AtomicBool = AtomicBool::new(false);

fn live_sessions() -> &'static Mutex<Vec<Weak<Session>>> {
    static LIVE: OnceLock<Mutex<Vec<Weak<Session>>>> = OnceLock::new();
    LIVE.get_or_init(Mutex::default)
}

fn track_session(session: &Arc<Session>) {
    let mut live = live_sessions().lock().unwrap();
    live.retain(|entry| entry.strong_count() > 0);
    live.push(Arc::downgrade(session));
}

pub(crate) fn kill_all_children() {
    EXITING.store(true, Ordering::SeqCst);
    let active: Vec<Arc<Session>> = {
        let mut live = live_sessions().lock().unwrap();
        live.retain(|entry| entry.strong_count() > 0);
        live.iter().filter_map(Weak::upgrade).collect()
    };
    for session in active {
        if let Ok(mut child) = session.child.lock() {
            let _ = child.start_kill();
        }
    }
}

pub(crate) async fn clear() {
    sessions().lock().unwrap().clear();
    let starts = std::mem::take(&mut pending().lock().unwrap().starts);
    for start in starts {
        let _ = start.await;
    }
    let active: Vec<Arc<Session>> = {
        let mut live = live_sessions().lock().unwrap();
        live.retain(|entry| entry.strong_count() > 0);
        live.iter().filter_map(Weak::upgrade).collect()
    };
    for session in active {
        if let Ok(mut child) = session.child.lock() {
            let _ = child.start_kill();
        }
        session._remote.terminate_now();
    }
    let terminations = std::mem::take(&mut pending().lock().unwrap().terminations);
    for termination in terminations {
        let _ = termination.await;
    }
}

struct RemoteSession {
    id: String,
    auth: Arc<aws::SsmAuth>,
    runtime: tokio::runtime::Handle,
    terminated: AtomicBool,
}
impl RemoteSession {
    fn terminate_now(&self) {
        if self.terminated.swap(true, Ordering::SeqCst) {
            return;
        }
        let id = self.id.clone();
        let auth = self.auth.clone();
        let task = self.runtime.spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(10), auth.terminate(&id)).await;
        });
        let mut pending = pending().lock().unwrap();
        pending.terminations.retain(|task| !task.is_finished());
        pending.terminations.push(task);
    }
}
impl Drop for RemoteSession {
    fn drop(&mut self) {
        self.terminate_now();
    }
}

struct Session {
    endpoint: SocketAddrV4,
    child: Mutex<Child>,
    used: Mutex<Instant>,
    _remote: RemoteSession,
    _output: OutputTask,
}

struct OutputTask(tokio::task::JoinHandle<()>);
impl Drop for OutputTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Clone)]
pub(crate) struct SsmLease(Arc<Session>);

impl Drop for SsmLease {
    fn drop(&mut self) {
        *self.0.used.lock().unwrap() = Instant::now();
    }
}

impl SsmLease {
    pub(crate) async fn open(&self) -> Result<tokio::net::TcpStream, String> {
        if !self.0.is_running() {
            return Err("The AWS SSM port-forwarding session has ended.".into());
        }
        tokio::net::TcpStream::connect(self.0.endpoint)
            .await
            .map_err(|_| "Could not reach the AWS SSM port-forwarding session.".into())
    }
}

impl Session {
    fn is_running(&self) -> bool {
        self.child
            .lock()
            .unwrap()
            .try_wait()
            .is_ok_and(|result| result.is_none())
    }
}

pub(crate) async fn lease(draft: &ConnectionDraft) -> Result<SsmLease, String> {
    if EXITING.load(Ordering::SeqCst) {
        return Err("SonicDB is closing.".into());
    }
    let Some(id) = &draft.id else {
        let session = Arc::new(start(draft).await?);
        track_session(&session);
        return Ok(SsmLease(session));
    };
    // A Redshift catalog can open several databases over the same endpoint.
    let route = serde_json::to_string(&(
        &draft.host,
        draft.port,
        &draft.endpoint_hostname,
        &draft.ssm,
        draft.aws.as_ref().map(|aws| (&aws.region, &aws.profile)),
    ))
    .expect("SSM settings contain only serializable fields");
    let key = (id.clone(), route);
    let slot = crate::metadata::with_active_request(|| {
        sessions().lock().unwrap().entry(key).or_default().clone()
    })?;
    let mut current = slot.lock().await;
    if let Some(session) = current.as_ref().filter(|s| s.is_running()) {
        return Ok(SsmLease(session.clone()));
    }
    let session = Arc::new(start(draft).await?);
    track_session(&session);
    *current = Some(session.clone());
    Ok(SsmLease(session))
}

fn plugin_path(explicit: &str) -> Result<PathBuf, String> {
    fn executable(path: &std::path::Path) -> bool {
        let Ok(metadata) = path.metadata() else {
            return false;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        metadata.is_file()
    }
    if !explicit.is_empty() {
        let path = PathBuf::from(explicit);
        return executable(&path)
            .then_some(path)
            .ok_or("The configured session-manager-plugin file is not executable.".into());
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain([
            "/opt/homebrew/bin".into(),
            "/usr/local/bin".into(),
            "/usr/local/sessionmanagerplugin/bin".into(),
        ])
        .filter(|dir| dir.is_absolute())
        .map(|dir| {
            dir.join(if cfg!(windows) {
                "session-manager-plugin.exe"
            } else {
                "session-manager-plugin"
            })
        })
        .find(|path| executable(path))
        .ok_or("Install the AWS Session Manager plugin or select its executable path.".into())
}

async fn start(draft: &ConnectionDraft) -> Result<Session, String> {
    let settings = draft.ssm.as_ref().expect("SSM transport settings");
    let plugin = plugin_path(&settings.plugin_path)?;
    let profile = if settings.aws_profile.is_empty() {
        draft.aws.as_ref().map_or("", |aws| aws.profile.as_str())
    } else {
        &settings.aws_profile
    };
    let region = aws::ssm_region(draft, profile, &settings.region).await?;
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|_| "Could not reserve a local port for AWS SSM.")?;
    let port = listener
        .local_addr()
        .map_err(|_| "Could not identify the AWS SSM local port.")?
        .port();
    let request = serde_json::json!({
        "Target": settings.target, "DocumentName": "AWS-StartPortForwardingSessionToRemoteHost",
        "Parameters": {
            "host": [&draft.host], "portNumber": [draft.port.to_string()], "localPortNumber": [port.to_string()]
        }
    }).to_string();
    let auth = aws::SsmAuth::resolve(draft.id.as_deref(), profile, &region).await?;
    let (response, remote) = start_remote(auth, request.clone()).await?;
    let endpoint = aws::ssm_endpoint(&region)?;
    drop(listener);
    let (child, output) =
        launch_plugin(plugin, &region, profile, &request, &response, &endpoint).await?;
    Ok(Session {
        child: Mutex::new(child),
        endpoint: SocketAddrV4::new(Ipv4Addr::LOCALHOST, port),
        used: Mutex::new(Instant::now()),
        _remote: remote,
        _output: output,
    })
}

async fn start_remote(
    auth: aws::SsmAuth,
    request: String,
) -> Result<(zeroize::Zeroizing<String>, RemoteSession), String> {
    // A caller can time out after AWS accepted StartSession. Keep reading the
    // bounded response so dropping the undeliverable guard still terminates it.
    let (send, receive) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let result = async {
            let response = auth.start(&request).await?;
            let payload: serde_json::Value =
                serde_json::from_str(&response).map_err(|_| "Invalid AWS SSM session response.")?;
            let id = payload["SessionId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or("AWS SSM did not return a session ID.")?;
            let remote = RemoteSession {
                id: id.to_owned(),
                auth: Arc::new(auth),
                runtime: tokio::runtime::Handle::current(),
                terminated: AtomicBool::new(false),
            };
            Ok((response, remote))
        }
        .await;
        let _ = send.send(result);
    });
    {
        let mut pending = pending().lock().unwrap();
        pending.starts.retain(|task| !task.is_finished());
        pending.starts.push(task);
    }
    receive
        .await
        .map_err(|_| "Could not start the AWS SSM session.")?
}

async fn launch_plugin(
    plugin: PathBuf,
    region: &str,
    profile: &str,
    request: &str,
    response: &str,
    endpoint: &str,
) -> Result<(Child, OutputTask), String> {
    if EXITING.load(Ordering::SeqCst) {
        return Err("SonicDB is closing.".into());
    }
    // New versions of the official plugin read the response from an
    // environment variable, keeping the session token out of process arguments.
    const RESPONSE: &str = "AWS_SSM_START_SESSION_RESPONSE";
    let mut child = Command::new(plugin)
        .args([RESPONSE, region, "StartSession", profile, request, endpoint])
        .env(RESPONSE, response)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Could not start the AWS Session Manager plugin.")?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let (ready, waiting) = tokio::sync::oneshot::channel();
    let output = OutputTask(tokio::spawn(async move {
        let mut ready = Some(ready);
        let mut line = Vec::new();
        let mut buffer = [0_u8; 1024];
        while let Ok(size @ 1..) = stdout.read(&mut buffer).await {
            for &byte in &buffer[..size] {
                if byte == b'\n' {
                    if line
                        .windows(b"Waiting for connections".len())
                        .any(|part| part == b"Waiting for connections")
                    {
                        if let Some(ready) = ready.take() {
                            let _ = ready.send(());
                        }
                    }
                    line.clear();
                } else if line.len() < 4096 {
                    line.push(byte);
                }
            }
        }
    }));
    tokio::select! {
        result = waiting => result.map_err(|_| "The AWS Session Manager plugin closed before forwarding was ready. Check the plugin version and managed node permissions.")?,
        _ = child.wait() => return Err("The AWS Session Manager plugin exited before forwarding was ready. Check the plugin version and managed node permissions.".into()),
    }
    Ok((child, output))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn plugin_receives_session_payload_in_environment_and_reports_readiness() {
        let directory = tempfile::tempdir().unwrap();
        let plugin = directory.path().join("session-manager-plugin");
        std::fs::write(
            &plugin,
            r#"#!/bin/sh
[ "$1" = "AWS_SSM_START_SESSION_RESPONSE" ] || exit 1
[ "$3" = "StartSession" ] || exit 2
[ "$AWS_SSM_START_SESSION_RESPONSE" = "fixture-payload" ] || exit 3
printf 'Port opened for fixture.\nWaiting for connections...\n'
exec /bin/sleep 30
"#,
        )
        .unwrap();
        std::fs::set_permissions(&plugin, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(plugin_path(plugin.to_str().unwrap()).unwrap(), plugin);
        let (mut child, _output) = tokio::time::timeout(
            Duration::from_secs(5),
            launch_plugin(
                plugin,
                "us-east-1",
                "example-profile",
                "{}",
                "fixture-payload",
                "https://ssm.us-east-1.amazonaws.com",
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(child.try_wait().unwrap().is_none());
        child.kill().await.unwrap();
    }
}
