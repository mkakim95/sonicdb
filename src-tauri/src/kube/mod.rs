//! Kubernetes port forwarding through the user's own `kubectl`.
//!
//! Each saved profile shares one `kubectl port-forward` process across its
//! query, metadata and cancel connections. The process binds an ephemeral
//! loopback port, so several clusters can forward the same remote port at
//! once. A process that exits is replaced on the next lease, and idle ones are
//! stopped by the sweeper and on quit.
pub(crate) mod model;

use crate::connections::model::ConnectionDraft;
use model::{KubeSettings, Target};
use std::{
    collections::HashMap,
    ffi::OsString,
    net::{Ipv4Addr, SocketAddrV4},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::{Child, Command},
};

type Slot = Arc<tokio::sync::Mutex<Option<Arc<Session>>>>;
type Sessions = Mutex<HashMap<(String, String), Slot>>;
const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Exec credential plugins (EKS, GKE, AKS, OIDC) can take far longer than a
/// database handshake, so start-up gets at least this long.
const MIN_START: Duration = Duration::from_secs(20);
const LINE_LIMIT: usize = 4096;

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

fn kill_live() {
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

pub(crate) fn kill_all_children() {
    EXITING.store(true, Ordering::SeqCst);
    kill_live();
}

pub(crate) fn clear() {
    sessions().lock().unwrap().clear();
    kill_live();
}

struct Session {
    endpoint: SocketAddrV4,
    child: Mutex<Child>,
    /// Set when kubectl reports that the pod behind the forward went away
    /// while the process itself kept running.
    broken: Arc<AtomicBool>,
    used: Mutex<Instant>,
    _output: OutputTasks,
}

struct OutputTasks(Vec<tokio::task::JoinHandle<()>>);
impl Drop for OutputTasks {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

impl Session {
    fn is_running(&self) -> bool {
        !self.broken.load(Ordering::SeqCst)
            && self
                .child
                .lock()
                .unwrap()
                .try_wait()
                .is_ok_and(|result| result.is_none())
    }
}

#[derive(Clone)]
pub(crate) struct KubeLease(Arc<Session>);

impl Drop for KubeLease {
    fn drop(&mut self) {
        *self.0.used.lock().unwrap() = Instant::now();
    }
}

impl KubeLease {
    pub(crate) async fn open(&self) -> Result<tokio::net::TcpStream, String> {
        if !self.0.is_running() {
            return Err(
                "The Kubernetes port-forward has ended. Reconnect to start it again.".into(),
            );
        }
        tokio::net::TcpStream::connect(self.0.endpoint)
            .await
            .map_err(|_| "Could not reach the Kubernetes port-forward.".into())
    }

    pub(crate) fn is_closed(&self) -> bool {
        !self.0.is_running()
    }
}

pub(crate) async fn lease(draft: &ConnectionDraft) -> Result<KubeLease, String> {
    if EXITING.load(Ordering::SeqCst) {
        return Err("SonicDB is closing.".into());
    }
    let settings = draft
        .kube
        .as_ref()
        .ok_or("The Kubernetes route is not configured.")?;
    let Some(id) = &draft.id else {
        let session = Arc::new(start(draft, settings).await?);
        track_session(&session);
        return Ok(KubeLease(session));
    };
    // Every database of one profile shares the forward to one remote port.
    let route = serde_json::to_string(&(draft.port, settings))
        .expect("Kubernetes settings contain only serializable fields");
    let key = (id.clone(), route);
    let slot = crate::metadata::with_active_request(|| {
        sessions().lock().unwrap().entry(key).or_default().clone()
    })?;
    let mut current = slot.lock().await;
    if let Some(session) = current.as_ref().filter(|s| s.is_running()) {
        return Ok(KubeLease(session.clone()));
    }
    let session = Arc::new(start(draft, settings).await?);
    track_session(&session);
    *current = Some(session.clone());
    Ok(KubeLease(session))
}

fn executable(path: &Path) -> bool {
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

/// A desktop app launched from the Dock inherits a minimal `PATH`, so the
/// usual package-manager and Kubernetes desktop locations are searched too.
fn search_dirs() -> Vec<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    std::env::split_paths(&path)
        .chain(
            ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
                .into_iter()
                .map(PathBuf::from),
        )
        .chain(home.into_iter().flat_map(|home| {
            [".rd/bin", ".local/bin", "bin", "google-cloud-sdk/bin"].map(|dir| home.join(dir))
        }))
        .chain(std::iter::once(PathBuf::from(
            "/Applications/Docker.app/Contents/Resources/bin",
        )))
        .filter(|dir| dir.is_absolute())
        .collect()
}

fn kubectl_path(explicit: &str) -> Result<PathBuf, String> {
    if !explicit.is_empty() {
        let path = PathBuf::from(explicit);
        return executable(&path)
            .then_some(path)
            .ok_or("The configured kubectl file is not executable.".into());
    }
    let name = if cfg!(windows) {
        "kubectl.exe"
    } else {
        "kubectl"
    };
    search_dirs()
        .into_iter()
        .map(|dir| dir.join(name))
        .find(|path| executable(path))
        .ok_or("Install kubectl or choose its executable path.".into())
}

/// Exec credential plugins are found through the child's `PATH`, which must
/// include kubectl's own directory and the same fallbacks used to find it.
fn child_path(kubectl: &Path) -> Option<OsString> {
    let dirs = kubectl
        .parent()
        .map(Path::to_path_buf)
        .into_iter()
        .chain(search_dirs());
    std::env::join_paths(dirs).ok()
}

fn command(kubectl: &Path, settings: &KubeSettings) -> Command {
    let mut command = Command::new(kubectl);
    if let Some(path) = child_path(kubectl) {
        command.env("PATH", path);
    }
    // Values are single `--flag=value` arguments, so none can become a flag.
    if !settings.kubeconfig.is_empty() {
        command.arg(format!("--kubeconfig={}", settings.kubeconfig));
    }
    if !settings.context.is_empty() {
        command.arg(format!("--context={}", settings.context));
    }
    if !settings.namespace.is_empty() {
        command.arg(format!("--namespace={}", settings.namespace));
    }
    command.stdin(Stdio::null()).kill_on_drop(true);
    command
}

/// Only kubectl's own diagnostic lines are shown, bounded and without control
/// characters, so a misbehaving credential plugin cannot flood the UI.
fn diagnostic(line: &str) -> Option<String> {
    let line = line.trim();
    let lower = line.to_ascii_lowercase();
    let relevant = lower.starts_with("error")
        || lower.starts_with("unable to connect")
        || lower.contains("forbidden")
        || lower.contains("not found")
        || lower.contains("lost connection to pod");
    relevant.then(|| {
        line.chars()
            .filter(|c| !c.is_control())
            .take(300)
            .collect::<String>()
    })
}

async fn read_lines<R: AsyncRead + Unpin>(mut reader: R, mut each: impl FnMut(&str)) {
    let mut line = Vec::new();
    let mut buffer = [0_u8; 1024];
    while let Ok(size @ 1..) = reader.read(&mut buffer).await {
        for &byte in &buffer[..size] {
            if byte == b'\n' {
                each(&String::from_utf8_lossy(&line));
                line.clear();
            } else if line.len() < LINE_LIMIT {
                line.push(byte);
            }
        }
    }
    if !line.is_empty() {
        each(&String::from_utf8_lossy(&line));
    }
}

/// `Forwarding from 127.0.0.1:54321 -> 5432`
fn forwarded_port(line: &str) -> Option<u16> {
    let rest = line.trim().strip_prefix("Forwarding from 127.0.0.1:")?;
    let (port, _) = rest.split_once(" -> ")?;
    port.parse().ok().filter(|port| *port != 0)
}

fn failure(stage: &str, detail: Option<String>) -> String {
    match detail {
        Some(detail) => format!("{stage}: {detail}"),
        None => format!("{stage}. Check the Kubernetes context, namespace and target."),
    }
}

async fn start(draft: &ConnectionDraft, settings: &KubeSettings) -> Result<Session, String> {
    let kubectl = kubectl_path(&settings.kubectl_path)?;
    let budget = Duration::from_secs(draft.connect_timeout_seconds).max(MIN_START);
    tokio::time::timeout(budget, async {
        let target = match model::parse_target(&settings.target)? {
            Target::Resource(resource) => resource.to_owned(),
            Target::Selector(selector) => {
                format!(
                    "pod/{}",
                    resolve_selector(&kubectl, settings, selector).await?
                )
            }
        };
        launch(&kubectl, settings, &target, draft.port).await
    })
    .await
    .map_err(|_| {
        "kubectl port-forward was not ready in time. Check the cluster connection and sign-in."
            .to_string()
    })?
}

/// A selector names whichever pod is serving now, so it is resolved at every
/// start: a restarted pod with a new name is picked up by the next lease.
async fn resolve_selector(
    kubectl: &Path,
    settings: &KubeSettings,
    selector: &str,
) -> Result<String, String> {
    let output = command(kubectl, settings)
        .args([
            "get",
            "pods",
            &format!("--selector={selector}"),
            "--field-selector=status.phase=Running",
            "--request-timeout=20s",
            r#"--output=jsonpath={range .items[*]}{.metadata.name}{"\t"}{.metadata.deletionTimestamp}{"\t"}{range .status.conditions[?(@.type=="Ready")]}{.status}{end}{"\n"}{end}"#,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|_| "Could not start kubectl.")?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr)
            .lines()
            .rev()
            .find_map(diagnostic);
        return Err(failure("kubectl could not list pods", detail));
    }
    pick_pod(&String::from_utf8_lossy(&output.stdout))
        .ok_or_else(|| "No running pod matches the label selector in this namespace.".to_string())
}

/// Prefer a ready pod that is not terminating; fall back to any pod that is
/// not terminating, so a pod without a readiness probe still qualifies.
fn pick_pod(listing: &str) -> Option<String> {
    let pods: Vec<(&str, bool)> = listing
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let name = fields.next()?.trim();
            let deleting = !fields.next().unwrap_or("").trim().is_empty();
            let ready = fields.next().unwrap_or("").trim() == "True";
            (!name.is_empty() && !deleting).then_some((name, ready))
        })
        .collect();
    pods.iter()
        .find(|(_, ready)| *ready)
        .or_else(|| pods.first())
        .map(|(name, _)| (*name).to_owned())
}

async fn launch(
    kubectl: &Path,
    settings: &KubeSettings,
    target: &str,
    remote_port: u16,
) -> Result<Session, String> {
    if EXITING.load(Ordering::SeqCst) {
        return Err("SonicDB is closing.".into());
    }
    // `:port` asks kubectl for an ephemeral local port, which it reports once
    // the listener is bound. Nothing else can claim it in between.
    let mut child = command(kubectl, settings)
        .args([
            "port-forward",
            "--address=127.0.0.1",
            target,
            &format!(":{remote_port}"),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Could not start kubectl.")?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (ready, waiting) = tokio::sync::oneshot::channel();
    let stdout_task = tokio::spawn(async move {
        let mut ready = Some(ready);
        read_lines(stdout, |line| {
            if let Some(port) = forwarded_port(line) {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(port);
                }
            }
        })
        .await;
    });
    let broken = Arc::new(AtomicBool::new(false));
    let last_error = Arc::new(Mutex::new(None::<String>));
    let stderr_task = {
        let broken = broken.clone();
        let last_error = last_error.clone();
        tokio::spawn(async move {
            read_lines(stderr, |line| {
                if line.contains("lost connection to pod") {
                    broken.store(true, Ordering::SeqCst);
                }
                if let Some(detail) = diagnostic(line) {
                    *last_error.lock().unwrap() = Some(detail);
                }
            })
            .await;
        })
    };
    let output = OutputTasks(vec![stdout_task, stderr_task]);
    let port = tokio::select! {
        port = waiting => port.ok(),
        _ = child.wait() => None,
    };
    let Some(port) = port else {
        // Give the stderr reader a moment to record why kubectl exited.
        let _ = tokio::time::timeout(Duration::from_millis(200), child.wait()).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let detail = last_error.lock().unwrap().clone();
        return Err(failure("kubectl port-forward failed", detail));
    };
    Ok(Session {
        endpoint: SocketAddrV4::new(Ipv4Addr::LOCALHOST, port),
        child: Mutex::new(child),
        broken,
        used: Mutex::new(Instant::now()),
        _output: output,
    })
}

/// One context in the user's kubeconfig, for the connection form's picker.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct KubeContextSummary {
    pub name: String,
    pub namespace: Option<String>,
    pub cluster: Option<String>,
    pub current: bool,
}

/// `kubectl config view` redacts credentials, and only names are kept.
fn parse_contexts(json: &str) -> Result<Vec<KubeContextSummary>, String> {
    let config: serde_json::Value =
        serde_json::from_str(json).map_err(|_| "Could not read the kubeconfig.")?;
    let current = config["current-context"].as_str().unwrap_or_default();
    let text = |value: &serde_json::Value| {
        value
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    Ok(config["contexts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let name = text(&entry["name"])?;
            Some(KubeContextSummary {
                current: name == current,
                namespace: text(&entry["context"]["namespace"]),
                cluster: text(&entry["context"]["cluster"]),
                name,
            })
        })
        .take(1000)
        .collect())
}

#[tauri::command]
pub async fn list_kube_contexts(
    kubeconfig: String,
    kubectl_path: String,
) -> Result<Vec<KubeContextSummary>, String> {
    let settings = KubeSettings {
        kubeconfig,
        kubectl_path,
        target: "svc/placeholder".into(),
        ..Default::default()
    };
    settings.validate()?;
    let kubectl = self::kubectl_path(&settings.kubectl_path)?;
    let output = tokio::time::timeout(
        Duration::from_secs(10),
        command(&kubectl, &settings)
            .args(["config", "view", "--output=json"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| "Reading Kubernetes contexts timed out.")?
    .map_err(|_| "Could not start kubectl.")?;
    if !output.status.success() || output.stdout.len() > 16 << 20 {
        return Err("Could not read Kubernetes contexts.".into());
    }
    parse_contexts(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fake_kubectl(directory: &Path, script: &str) -> PathBuf {
        let path = directory.join("kubectl");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    fn settings(kubectl: &Path, target: &str) -> KubeSettings {
        KubeSettings {
            context: "dev".into(),
            namespace: "data".into(),
            target: target.into(),
            kubeconfig: String::new(),
            kubectl_path: kubectl.to_str().unwrap().into(),
        }
    }

    #[test]
    fn contexts_list_names_and_mark_the_current_one() {
        let contexts = parse_contexts(
            r#"{"current-context":"prod","contexts":[
                {"name":"dev","context":{"cluster":"dev-cluster","namespace":"data"}},
                {"name":"prod","context":{"cluster":"prod-cluster"}},
                {"context":{}}
            ]}"#,
        )
        .unwrap();
        assert_eq!(contexts.len(), 2);
        assert_eq!(contexts[0].name, "dev");
        assert_eq!(contexts[0].namespace.as_deref(), Some("data"));
        assert!(!contexts[0].current);
        assert!(contexts[1].current);
        assert!(contexts[1].namespace.is_none());
        assert!(parse_contexts("{}").unwrap().is_empty());
        assert!(parse_contexts("not json").is_err());
    }

    #[test]
    fn readiness_line_reports_the_ephemeral_port() {
        assert_eq!(
            forwarded_port("Forwarding from 127.0.0.1:54321 -> 5432"),
            Some(54321)
        );
        assert_eq!(forwarded_port("Forwarding from [::1]:54321 -> 5432"), None);
        assert_eq!(forwarded_port("Handling connection for 54321"), None);
    }

    #[test]
    fn selector_prefers_a_ready_pod_that_is_not_terminating() {
        let listing = "pg-0\t2026-01-01T00:00:00Z\tTrue\npg-1\t\tFalse\npg-2\t\tTrue\n";
        assert_eq!(pick_pod(listing).as_deref(), Some("pg-2"));
        assert_eq!(pick_pod("pg-1\t\t\n").as_deref(), Some("pg-1"));
        assert_eq!(pick_pod("pg-0\t2026-01-01T00:00:00Z\tTrue\n"), None);
        assert_eq!(pick_pod(""), None);
    }

    #[test]
    fn diagnostics_are_bounded_and_ignore_unrelated_output() {
        assert_eq!(
            diagnostic("error: context \"prod\" does not exist").as_deref(),
            Some("error: context \"prod\" does not exist")
        );
        assert!(diagnostic("Opening browser for sign-in…").is_none());
        assert_eq!(
            diagnostic(&format!("error: {}", "x".repeat(1000)))
                .unwrap()
                .len(),
            300
        );
    }

    #[tokio::test]
    async fn port_forward_uses_scoped_flags_and_reaches_the_reported_port() {
        let directory = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let kubectl = fake_kubectl(
            directory.path(),
            &format!(
                r#"#!/bin/sh
[ "$1" = "--context=dev" ] || exit 11
[ "$2" = "--namespace=data" ] || exit 12
[ "$3" = "port-forward" ] || exit 13
[ "$4" = "--address=127.0.0.1" ] || exit 14
[ "$5" = "svc/postgres" ] || exit 15
[ "$6" = ":5432" ] || exit 16
printf 'Forwarding from 127.0.0.1:{port} -> 5432\n'
exec /bin/sleep 30
"#
            ),
        );
        let settings = settings(&kubectl, "svc/postgres");
        let session = launch(&kubectl, &settings, "svc/postgres", 5432)
            .await
            .unwrap();
        assert_eq!(session.endpoint.port(), port);
        let lease = KubeLease(Arc::new(session));
        assert!(!lease.is_closed());
        lease.open().await.unwrap();
        lease.0.child.lock().unwrap().start_kill().unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(lease.is_closed());
        assert!(lease.open().await.unwrap_err().contains("has ended"));
    }

    #[tokio::test]
    async fn http_through_the_forward_keeps_the_original_host() {
        use tokio::io::AsyncWriteExt;
        let server = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = server.local_addr().unwrap().port();
        let served = tokio::spawn(async move {
            let (mut socket, _) = server.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let size = socket.read(&mut request).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
            String::from_utf8_lossy(&request[..size]).into_owned()
        });
        let directory = tempfile::tempdir().unwrap();
        let kubectl = fake_kubectl(
            directory.path(),
            &format!("#!/bin/sh\nprintf 'Forwarding from 127.0.0.1:{port} -> 8123\\n'\nexec /bin/sleep 30\n"),
        );
        let settings = settings(&kubectl, "svc/clickhouse");
        let lease = KubeLease(Arc::new(
            launch(&kubectl, &settings, "svc/clickhouse", 8123)
                .await
                .unwrap(),
        ));
        let forwarder = crate::ssh::forward::Forwarder::open(
            crate::ssh::forward::Upstream::Kube(lease),
            "clickhouse.data.svc",
            8123,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let client = forwarder
            .configure(reqwest::Client::builder())
            .unwrap()
            .build()
            .unwrap();
        let body = client
            .get("http://clickhouse.data.svc:8123/ping")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "ok");
        let request = served.await.unwrap();
        assert!(request.starts_with("GET /ping HTTP/1.1"));
        assert!(request.contains("host: clickhouse.data.svc:8123"));
    }

    #[tokio::test]
    async fn a_failed_forward_reports_kubectl_diagnostics() {
        let directory = tempfile::tempdir().unwrap();
        let kubectl = fake_kubectl(
            directory.path(),
            "#!/bin/sh\necho 'error: services \"postgres\" not found' >&2\nexit 1\n",
        );
        let settings = settings(&kubectl, "svc/postgres");
        let error = launch(&kubectl, &settings, "svc/postgres", 5432)
            .await
            .err()
            .unwrap();
        assert_eq!(
            error,
            "kubectl port-forward failed: error: services \"postgres\" not found"
        );
    }

    #[tokio::test]
    async fn a_lost_pod_marks_a_running_forward_as_ended() {
        let directory = tempfile::tempdir().unwrap();
        let kubectl = fake_kubectl(
            directory.path(),
            "#!/bin/sh\nprintf 'Forwarding from 127.0.0.1:40000 -> 5432\\n'\nsleep 0.2\necho 'E1205 portforward.go:413] lost connection to pod' >&2\nexec /bin/sleep 30\n",
        );
        let settings = settings(&kubectl, "pod/pg-0");
        let lease = KubeLease(Arc::new(
            launch(&kubectl, &settings, "pod/pg-0", 5432).await.unwrap(),
        ));
        assert!(!lease.is_closed());
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(lease.is_closed());
    }

    #[tokio::test]
    async fn a_label_selector_resolves_to_a_ready_pod() {
        let directory = tempfile::tempdir().unwrap();
        let kubectl = fake_kubectl(
            directory.path(),
            r#"#!/bin/sh
[ "$3" = "get" ] || exit 21
[ "$5" = "--selector=app=postgres" ] || exit 22
printf 'pg-old\t2026-01-01T00:00:00Z\tTrue\npg-new\t\tTrue\n'
"#,
        );
        let settings = settings(&kubectl, "app=postgres");
        assert_eq!(
            resolve_selector(&kubectl, &settings, "app=postgres")
                .await
                .unwrap(),
            "pg-new"
        );
    }
}
