#![forbid(unsafe_code)]

use std::env;
use std::error::Error;
use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(any(target_os = "windows", target_os = "macos"))]
use codexhost_platform::discover_desktop_managed_codex_cli;
use codexhost_platform::{
    CODEX_CLI_PATH_ENV, STOCK_CODEX_PATH_ENV, canonical_existing_file,
    configure_background_command, node_entrypoint_path, proxy_environment, spawn_supervised,
    validate_proxy_target,
};

mod desktop_invocation;
mod local_runtime_lease;
mod process_identity;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod remote_lifecycle;

use local_runtime_lease::LocalRuntimeLease;

pub type ShimResult<T> = Result<T, Box<dyn Error>>;

pub const HOST_NODE_PATH_ENV: &str = "CODEXHOST_HOST_NODE_PATH";
pub const HOST_RUNTIME_PATH_ENV: &str = "CODEXHOST_HOST_RUNTIME_PATH";
pub const REMOTE_SSH_MANAGED_ENV: &str = "CODEXHOST_REMOTE_SSH_MANAGED";
const DATA_DIRECTORY_ENV: &str = "CODEXHOST_DATA_DIR";
const LAUNCHER_PID_ENV: &str = "CODEXHOST_LAUNCHER_PID";
const NPM_NODE_PATH_ENV: &str = "CODEXHOST_NPM_NODE_PATH";
const NPM_PACKAGE_ROOT_ENV: &str = "CODEXHOST_NPM_PACKAGE_ROOT";
const REMOTE_LISTENER_CHILD_ENV: &str = "CODEXHOST_REMOTE_LISTENER_CHILD";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_LISTENER_ENV: &str = "CODEXHOST_LOCAL_LISTENER";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_LISTENER_CHILD_ENV: &str = "CODEXHOST_LOCAL_LISTENER_CHILD";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_HOST_DIRECTORY: &str = "local-host-runtime-v1";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_HOST_SOCKET_FILE: &str = "app-server.sock";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_HOST_ENABLED_FILE: &str = "enabled";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_HOST_PID_FILE: &str = "listener.pid";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_HOST_RUNTIME_FILE: &str = "runtime-path";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const LOCAL_HOST_RUNTIME_IDENTITY_FILE: &str = "runtime-identity";
const INTERNAL_ORIGINATOR_OVERRIDE_ENV: &str = "CODEX_INTERNAL_ORIGINATOR_OVERRIDE";
const DESKTOP_ORIGINATOR: &str = "Codex Desktop";

/// Optional lifecycle hooks for diagnostics around the byte-transparent proxy core.
pub trait ProxyObserver {
    fn invocation(&self, _arguments: &[OsString], _stock_codex_path: &Path) {}

    fn exit(&self, _child_id: u32, _status: &ExitStatus, _elapsed: Duration) {}
}

struct NoopProxyObserver;

impl ProxyObserver for NoopProxyObserver {}

fn copy_stream<R, W>(mut reader: R, mut writer: W) -> io::Result<u64>
where
    R: Read,
    W: Write,
{
    let mut buffer = [0_u8; 16 * 1024];
    let mut copied = 0_u64;
    loop {
        let count = match reader.read(&mut buffer) {
            Ok(0) => return Ok(copied),
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        writer.write_all(&buffer[..count])?;
        writer.flush()?;
        copied += count as u64;
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
struct ShutdownSignals {
    pending: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    registrations: Vec<signal_hook::SigId>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl ShutdownSignals {
    fn install() -> ShimResult<Self> {
        use nix::sys::signal::{SigSet, Signal};
        use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
        use signal_hook::flag::register_usize;
        use std::sync::Arc;
        use std::sync::atomic::AtomicUsize;

        let mut managed = SigSet::empty();
        for signal in [Signal::SIGTERM, Signal::SIGINT, Signal::SIGHUP] {
            managed.add(signal);
        }
        managed.thread_unblock()?;

        let pending = Arc::new(AtomicUsize::new(0));
        let mut registrations = Vec::new();
        for signal in [SIGTERM, SIGINT, SIGHUP] {
            registrations.push(register_usize(
                signal,
                Arc::clone(&pending),
                signal as usize,
            )?);
        }
        Ok(Self {
            pending,
            registrations,
        })
    }

    fn pending(&self) -> Option<i32> {
        use std::sync::atomic::Ordering;

        let signal = self.pending.swap(0, Ordering::SeqCst);
        (signal != 0).then_some(signal as i32)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl Drop for ShutdownSignals {
    fn drop(&mut self) {
        for registration in self.registrations.drain(..) {
            signal_hook::low_level::unregister(registration);
        }
    }
}

#[cfg(target_os = "windows")]
struct ShutdownSignals;

#[cfg(target_os = "windows")]
impl ShutdownSignals {
    fn install() -> ShimResult<Self> {
        Ok(Self)
    }
}

struct ChildOutcome {
    status: ExitStatus,
    forwarded_signal: Option<i32>,
    forced: bool,
    terminated_descendants: bool,
    desktop_input_closed: bool,
}

#[cfg(target_os = "macos")]
const PROCESS_TREE_REFRESH_INTERVAL: Duration = Duration::from_millis(20);
#[cfg(target_os = "linux")]
const PROCESS_TREE_REFRESH_INTERVAL: Duration = Duration::from_millis(500);

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn process_tree_refresh_due(
    last_refresh: Option<Instant>,
    now: Instant,
    root_exited: bool,
) -> bool {
    root_exited
        || last_refresh.is_none_or(|last_refresh| {
            now.saturating_duration_since(last_refresh) >= PROCESS_TREE_REFRESH_INTERVAL
        })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn wait_for_child(
    child: &mut codexhost_platform::SupervisedChild,
    signals: &ShutdownSignals,
    desktop_input: Option<&std::sync::mpsc::Receiver<io::Result<u64>>>,
) -> ShimResult<ChildOutcome> {
    const POLL_INTERVAL: Duration = Duration::from_millis(20);
    const TERMINATION_GRACE: Duration = Duration::from_secs(2);

    let mut root_status = None;
    let mut forwarded_signal = None;
    let mut deadline = None;
    let mut forced = false;
    let mut terminated_descendants = false;
    let mut desktop_input_closed = false;
    let mut last_process_tree_refresh = None;
    loop {
        if root_status.is_none() {
            root_status = child.try_wait()?;
        }
        // `has_live_processes` takes a full system process snapshot so escaped descendants can
        // still be attributed to this launch. Preserve the responsive macOS observation needed
        // for descendants that create a new process group; throttle Linux snapshots to avoid the
        // measured idle CPU regression. Root exit and lifecycle signals still trigger immediate
        // snapshots through this branch or the signal operations.
        let now = Instant::now();
        let refresh_process_tree =
            process_tree_refresh_due(last_process_tree_refresh, now, root_status.is_some());
        let has_live_processes = if refresh_process_tree {
            let has_live_processes = child.has_live_processes()?;
            #[cfg(all(target_os = "macos", feature = "test-utils"))]
            if let Some(path) = env::var_os("CODEXHOST_TEST_PROCESS_OBSERVATIONS") {
                // The stderr pump holds its output lock for the child's lifetime.
                // Use a test-only file to acknowledge completed observations.
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)?
                    .write_all(b".")?;
            }
            last_process_tree_refresh = Some(now);
            has_live_processes
        } else {
            true
        };
        if let Some(status) = root_status.as_ref()
            && !has_live_processes
        {
            return Ok(ChildOutcome {
                status: *status,
                forwarded_signal,
                forced,
                terminated_descendants,
                desktop_input_closed,
            });
        }
        if !desktop_input_closed
            && root_status.is_none()
            && desktop_input.is_some_and(|input| input.try_recv().is_ok())
        {
            child.terminate()?;
            desktop_input_closed = true;
            deadline = Some(Instant::now() + TERMINATION_GRACE);
        } else if let Some(signal) = signals.pending().filter(|_| forwarded_signal.is_none()) {
            child.forward_signal(signal)?;
            forwarded_signal = Some(signal);
            deadline = Some(Instant::now() + TERMINATION_GRACE);
        } else if root_status.is_some() && deadline.is_none() && has_live_processes {
            child.terminate()?;
            terminated_descendants = true;
            deadline = Some(Instant::now() + TERMINATION_GRACE);
        }
        if !forced && deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            child.force_terminate()?;
            forced = true;
        }
        thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(target_os = "windows")]
fn wait_for_child(
    child: &mut codexhost_platform::SupervisedChild,
    _signals: &ShutdownSignals,
    desktop_input: Option<&std::sync::mpsc::Receiver<io::Result<u64>>>,
) -> ShimResult<ChildOutcome> {
    const POLL_INTERVAL: Duration = Duration::from_millis(20);
    const TERMINATION_GRACE: Duration = Duration::from_secs(2);

    let mut desktop_input_closed = false;
    let mut deadline = None;
    let mut forced = false;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(ChildOutcome {
                status,
                forwarded_signal: None,
                forced,
                terminated_descendants: false,
                desktop_input_closed,
            });
        }
        if !desktop_input_closed && desktop_input.is_some_and(|input| input.try_recv().is_ok()) {
            child.terminate()?;
            desktop_input_closed = true;
            deadline = Some(Instant::now() + TERMINATION_GRACE);
        }
        if !forced && deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            child.force_terminate()?;
            forced = true;
        }
        thread::sleep(POLL_INTERVAL);
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn exit_signal(status: &ExitStatus) -> Option<i32> {
    use std::os::unix::process::ExitStatusExt;

    status.signal()
}

#[cfg(target_os = "windows")]
fn exit_signal(_status: &ExitStatus) -> Option<i32> {
    None
}

/// Returns the position of the Codex `app-server` subcommand after supported global options.
///
/// An arbitrary later argument named `app-server` is not treated as a subcommand. This keeps the
/// Shim transparent for prompts and subcommands whose values happen to contain the same text.
#[must_use]
pub fn app_server_subcommand_index(arguments: &[OsString]) -> Option<usize> {
    const VALUE_OPTIONS: &[&str] = &[
        "-c",
        "--config",
        "--enable",
        "--disable",
        "--remote",
        "--remote-auth-token-env",
        "-m",
        "--model",
        "--local-provider",
        "-p",
        "--profile",
        "-s",
        "--sandbox",
        "-C",
        "--cd",
    ];
    const FLAG_OPTIONS: &[&str] = &[
        "--strict-config",
        "--oss",
        "--dangerously-bypass-approvals-and-sandbox",
        "--dangerously-bypass-hook-trust",
    ];

    let mut index = 0;
    while let Some(argument) = arguments.get(index).and_then(|value| value.to_str()) {
        if argument == "app-server" {
            return Some(index);
        }
        if VALUE_OPTIONS.contains(&argument) {
            arguments.get(index + 1)?;
            index += 2;
            continue;
        }
        if VALUE_OPTIONS.iter().any(|option| {
            argument
                .strip_prefix(option)
                .is_some_and(|remainder| remainder.starts_with('='))
        }) || FLAG_OPTIONS.contains(&argument)
        {
            index += 1;
            continue;
        }
        return None;
    }
    None
}

/// Returns whether the app-server invocation belongs to the Skysight memory summarizer.
///
/// Skysight starts a short-lived stock Codex app-server with the dedicated `openai-memgen`
/// provider. That auxiliary server must not be replaced by the long-lived codexhost Host Runtime.
#[must_use]
fn is_skysight_memory_app_server(arguments: &[OsString]) -> bool {
    const CONFIG_OPTIONS: &[&str] = &["-c", "--config"];

    let mut index = 0;
    while index < arguments.len() {
        let Some(argument) = arguments.get(index).and_then(|value| value.to_str()) else {
            return false;
        };

        // Read only real Codex config overrides. Codex accepts them on either side of the
        // app-server subcommand, so scanning the complete invocation is required for Skysight.
        // Exact key/value parsing avoids treating an unrelated mention as a memory invocation.
        let config_value = if CONFIG_OPTIONS.contains(&argument) {
            index += 1;
            arguments.get(index).and_then(|value| value.to_str())
        } else {
            CONFIG_OPTIONS.iter().find_map(|option| {
                argument
                    .strip_prefix(option)
                    .and_then(|remainder| remainder.strip_prefix('='))
            })
        };

        if config_value.is_some_and(|value| {
            let Some((key, configured_value)) = value.split_once('=') else {
                return false;
            };
            key.trim() == "model_provider"
                && configured_value
                    .trim()
                    .trim_matches(['\'', '"'])
                    .eq("openai-memgen")
        }) {
            return true;
        }
        index += 1;
    }
    false
}

/// Returns whether this invocation starts an app-server instance owned by the Host Runtime.
///
/// App-server management commands such as `proxy` and `daemon` must stay on the stock Codex CLI.
/// In particular, Codex Desktop's SSH transport runs `app-server proxy` as a byte-transparent
/// bridge to the already-running Unix listener; replacing that bridge with the JSONL Host Runtime
/// would corrupt the WebSocket transport.
#[must_use]
pub fn should_start_host_runtime(arguments: &[OsString]) -> bool {
    should_start_host_runtime_for_originator(
        arguments,
        env::var_os(INTERNAL_ORIGINATOR_OVERRIDE_ENV).as_deref(),
    )
}

/// Applies the Host Runtime routing policy for an optional official Codex internal originator.
///
/// Official auxiliary services such as Skysight and Computer Use launch isolated app-servers with
/// an internal originator override. Those one-shot servers must remain on the stock Codex CLI.
#[must_use]
fn should_start_host_runtime_for_originator(
    arguments: &[OsString],
    internal_originator: Option<&OsStr>,
) -> bool {
    const VALUE_OPTIONS: &[&str] = &[
        "-c",
        "--config",
        "--enable",
        "--disable",
        "--listen",
        "--ws-auth",
        "--ws-token-file",
        "--ws-token-sha256",
        "--ws-shared-secret-file",
        "--ws-issuer",
        "--ws-audience",
        "--ws-max-clock-skew-seconds",
    ];
    const FLAG_OPTIONS: &[&str] = &["--strict-config", "--stdio", "--analytics-default-enabled"];

    let Some(app_server_index) = app_server_subcommand_index(arguments) else {
        return false;
    };
    // Internal Codex services own their auxiliary server lifecycle. Intercepting one of these
    // processes causes the caller to lose its one-shot response, as seen in Skysight summaries.
    if internal_originator.is_some_and(|originator| {
        !originator.is_empty() && originator != OsStr::new(DESKTOP_ORIGINATOR)
    }) || is_skysight_memory_app_server(arguments)
    {
        return false;
    }
    let mut index = app_server_index + 1;
    while let Some(argument) = arguments.get(index).and_then(|value| value.to_str()) {
        if VALUE_OPTIONS.contains(&argument) {
            if arguments.get(index + 1).is_none() {
                return false;
            }
            index += 2;
            continue;
        }
        if VALUE_OPTIONS.iter().any(|option| {
            argument
                .strip_prefix(option)
                .is_some_and(|remainder| remainder.starts_with('='))
        }) || FLAG_OPTIONS.contains(&argument)
        {
            index += 1;
            continue;
        }
        return false;
    }
    true
}

#[must_use]
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn is_default_remote_unix_listener(arguments: &[OsString]) -> bool {
    const VALUE_OPTIONS: &[&str] = &[
        "-c",
        "--config",
        "--enable",
        "--disable",
        "--ws-auth",
        "--ws-token-file",
        "--ws-token-sha256",
        "--ws-shared-secret-file",
        "--ws-issuer",
        "--ws-audience",
        "--ws-max-clock-skew-seconds",
    ];
    const FLAG_OPTIONS: &[&str] = &["--strict-config", "--analytics-default-enabled"];

    let Some(mut index) = app_server_subcommand_index(arguments).map(|index| index + 1) else {
        return false;
    };
    let mut saw_default_listener = false;
    while let Some(argument) = arguments.get(index).and_then(|value| value.to_str()) {
        if argument == "--stdio" {
            return false;
        }
        if argument == "--listen" {
            let Some(value) = arguments.get(index + 1).and_then(|value| value.to_str()) else {
                return false;
            };
            if saw_default_listener || value != "unix://" {
                return false;
            }
            saw_default_listener = true;
            index += 2;
            continue;
        }
        if let Some(value) = argument.strip_prefix("--listen=") {
            if saw_default_listener || value != "unix://" {
                return false;
            }
            saw_default_listener = true;
            index += 1;
            continue;
        }
        if VALUE_OPTIONS.contains(&argument) {
            if arguments.get(index + 1).is_none() {
                return false;
            }
            index += 2;
            continue;
        }
        if VALUE_OPTIONS.iter().any(|option| {
            argument
                .strip_prefix(option)
                .is_some_and(|remainder| remainder.starts_with('='))
        }) || FLAG_OPTIONS.contains(&argument)
        {
            index += 1;
            continue;
        }
        return false;
    }
    saw_default_listener
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn default_remote_socket_path() -> ShimResult<PathBuf> {
    let codex_home = env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))
        .ok_or("CODEX_HOME or HOME is required for the remote listener")?;
    Ok(codex_home
        .join("app-server-control")
        .join("app-server-control.sock"))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn socket_identity(socket_path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;

    std::fs::metadata(socket_path)
        .ok()
        .map(|metadata| (metadata.dev(), metadata.ino()))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn detach_remote_listener_session() -> ShimResult<()> {
    use nix::unistd::setsid;

    setsid().map(|_| ()).map_err(|error| {
        io::Error::other(format!(
            "could not detach the managed remote listener session: {error}"
        ))
    })?;
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stop_detached_listener(child: &mut std::process::Child) {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;

    let Ok(raw_process_id) = i32::try_from(child.id()) else {
        let _ = child.kill();
        let _ = child.wait();
        return;
    };
    let process_id = Pid::from_raw(raw_process_id);
    let _ = kill(process_id, Signal::SIGTERM);
    let deadline = Instant::now() + Duration::from_secs(2);
    while child.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn launch_detached_remote_listener(arguments: &[OsString]) -> ShimResult<i32> {
    use std::os::unix::net::UnixStream;

    const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
    const POLL_INTERVAL: Duration = Duration::from_millis(20);

    let current_executable = env::current_exe()?;
    let socket_path = default_remote_socket_path()?;
    let mut previous_socket = socket_identity(&socket_path);
    if previous_socket.is_some() {
        let stock_codex_path = env::var_os(STOCK_CODEX_PATH_ENV)
            .map(PathBuf::from)
            .ok_or_else(|| format!("{STOCK_CODEX_PATH_ENV} is required"))?;
        let launcher_managed = env::var_os(LAUNCHER_PID_ENV).is_some();
        let (node_path, host_runtime_path) = select_host_paths(
            env::var_os(HOST_NODE_PATH_ENV),
            env::var_os(HOST_RUNTIME_PATH_ENV),
            launcher_managed,
            env::var_os(NPM_NODE_PATH_ENV),
            env::var_os(NPM_PACKAGE_ROOT_ENV),
        );
        let node_path = node_path.as_deref().map(Path::new);
        let host_runtime_path = host_runtime_path.as_deref().map(Path::new);
        if remote_lifecycle::existing_listener_is_reusable(
            &socket_path,
            &stock_codex_path,
            node_path,
            host_runtime_path,
        )? {
            UnixStream::connect(&socket_path).map_err(|error| {
                format!(
                    "managed remote listener at {} is owned by the installed runtime but is not accepting connections: {error}",
                    socket_path.display()
                )
            })?;
            return Ok(0);
        }
        // No process owns the existing socket: a previous listener exited without
        // removing it. The replacement listener removes this stale path and binds
        // a new socket, and filesystems such as ext4 immediately hand the freed
        // inode number to that new socket. A stale (dev, ino) baseline would then
        // never look replaced and the healthy replacement would be terminated at
        // the startup timeout, so a connectable socket alone proves readiness.
        previous_socket = None;
    }
    let mut command = Command::new(&current_executable);
    command
        .args(arguments)
        .env(REMOTE_LISTENER_CHILD_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_background_command(&mut command);
    let mut child = command.spawn()?;
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        if let Some(status) = child.try_wait()? {
            return Err(
                format!("managed remote listener exited before readiness: {status}").into(),
            );
        }
        let current_socket = socket_identity(&socket_path);
        let socket_replaced = current_socket.is_some() && current_socket != previous_socket;
        if socket_replaced && UnixStream::connect(&socket_path).is_ok() {
            thread::sleep(POLL_INTERVAL);
            if let Some(status) = child.try_wait()? {
                return Err(
                    format!("managed remote listener exited after readiness: {status}").into(),
                );
            }
            return Ok(0);
        }
        if Instant::now() >= deadline {
            stop_detached_listener(&mut child);
            return Err(format!(
                "managed remote listener did not become ready at {} within {} seconds",
                socket_path.display(),
                STARTUP_TIMEOUT.as_secs()
            )
            .into());
        }
        thread::sleep(POLL_INTERVAL);
    }
}

fn select_host_paths(
    configured_node: Option<OsString>,
    configured_runtime: Option<OsString>,
    launcher_managed: bool,
    npm_node: Option<OsString>,
    npm_package_root: Option<OsString>,
) -> (Option<OsString>, Option<OsString>) {
    if launcher_managed && let (Some(node), Some(package_root)) = (npm_node, npm_package_root) {
        return (
            Some(node),
            Some(
                PathBuf::from(package_root)
                    .join("app")
                    .join("host-runtime.mjs")
                    .into_os_string(),
            ),
        );
    }
    (configured_node, configured_runtime)
}

#[must_use]
fn is_managed_remote_listener(arguments: &[OsString]) -> bool {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        env::var_os(REMOTE_SSH_MANAGED_ENV).as_deref() == Some(std::ffi::OsStr::new("1"))
            && is_default_remote_unix_listener(arguments)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = arguments;
        false
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChildMode {
    EphemeralHost,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    LocalListener,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    LocalProxy,
    Stock,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn local_host_directory(data_directory: &Path) -> PathBuf {
    data_directory.join(LOCAL_HOST_DIRECTORY)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn local_host_socket(data_directory: &Path) -> PathBuf {
    local_host_directory(data_directory).join(LOCAL_HOST_SOCKET_FILE)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn local_persistence_enabled(data_directory: &Path) -> bool {
    local_host_directory(data_directory)
        .join(LOCAL_HOST_ENABLED_FILE)
        .is_file()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn is_local_listener_environment() -> bool {
    env::var_os(LOCAL_LISTENER_ENV).as_deref() == Some(std::ffi::OsStr::new("1"))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn is_local_listener_environment() -> bool {
    false
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn local_listener_arguments(
    arguments: &[OsString],
    socket_path: &Path,
) -> ShimResult<Vec<OsString>> {
    let app_server_index = app_server_subcommand_index(arguments)
        .ok_or("local Host listener requires an app-server invocation")?;
    let mut result = arguments[..=app_server_index].to_vec();
    let mut index = app_server_index + 1;
    while index < arguments.len() {
        let argument = &arguments[index];
        let text = argument.to_string_lossy();
        if text == "--listen" {
            index += 2;
            continue;
        }
        if text.starts_with("--listen=") || text == "--stdio" {
            index += 1;
            continue;
        }
        result.push(argument.clone());
        index += 1;
    }
    let mut listen = OsString::from("unix://");
    listen.push(socket_path.as_os_str());
    result.push(OsString::from("--listen"));
    result.push(listen);
    Ok(result)
}

/// Content fingerprint of the Host Runtime bundle the listener would execute.
///
/// The installed path is stable across upgrades, so path equality alone would let
/// an older listener keep serving a socket after the runtime content changed.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn local_runtime_identity(runtime_path: &Path) -> ShimResult<String> {
    use sha2::{Digest, Sha256};

    let bytes = std::fs::read(runtime_path)?;
    Ok(format!("sha256:{:x}", Sha256::digest(bytes)))
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn recorded_runtime_identity(directory: &Path) -> Option<String> {
    std::fs::read_to_string(directory.join(LOCAL_HOST_RUNTIME_IDENTITY_FILE))
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn local_listener_pid(directory: &Path) -> Option<u32> {
    std::fs::read_to_string(directory.join(LOCAL_HOST_PID_FILE))
        .ok()?
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|process_id| *process_id > 0)
}

/// Last resort when the PID record is missing but a listener still holds the socket.
///
/// The socket owner is the node process running the Host Runtime entrypoint; only such a
/// candidate is signalled, so an unrelated program that happens to own the path is never
/// terminated. Process-scoped paths and a short-lived startup window are not portable, so the
/// newest Host Runtime candidate is the best available signal.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn discover_local_listener_pid() -> Option<u32> {
    use codexhost_platform::process_snapshots;

    process_snapshots()
        .ok()?
        .into_iter()
        .filter(|entry| {
            entry.id != std::process::id()
                && entry
                    .executable
                    .file_name()
                    .is_some_and(|name| name == "node" || name == "node.exe")
        })
        .max_by_key(|entry| entry.started_at_micros)
        .map(|entry| entry.id)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stop_local_listener(socket_path: &Path, directory: &Path) -> ShimResult<()> {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;
    use std::os::unix::net::UnixStream;

    let recorded_pid = local_listener_pid(directory);
    let process_id = recorded_pid.or_else(|| {
        (UnixStream::connect(socket_path).is_ok())
            .then(discover_local_listener_pid)
            .flatten()
    });
    let Some(process_id) = process_id else {
        if UnixStream::connect(socket_path).is_ok() {
            return Err(format!(
                "local Host socket {} is in use but its listener PID cannot be determined; \
                 stop it manually before starting the current Host Runtime",
                socket_path.display()
            )
            .into());
        }
        let _ = std::fs::remove_file(directory.join(LOCAL_HOST_RUNTIME_FILE));
        let _ = std::fs::remove_file(directory.join(LOCAL_HOST_RUNTIME_IDENTITY_FILE));
        return Ok(());
    };
    let signal = |signal: Signal| {
        let _ = kill(
            Pid::from_raw(i32::try_from(process_id).unwrap_or(i32::MAX)),
            signal,
        );
    };
    signal(Signal::SIGTERM);
    let deadline = Instant::now() + Duration::from_secs(3);
    while UnixStream::connect(socket_path).is_ok() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if UnixStream::connect(socket_path).is_ok() || codexhost_platform::process_exists(process_id) {
        signal(Signal::SIGKILL);
    }
    let kill_deadline = Instant::now() + Duration::from_secs(3);
    while UnixStream::connect(socket_path).is_ok() && Instant::now() < kill_deadline {
        thread::sleep(Duration::from_millis(20));
    }
    let _ = std::fs::remove_file(directory.join(LOCAL_HOST_PID_FILE));
    let _ = std::fs::remove_file(directory.join(LOCAL_HOST_RUNTIME_FILE));
    let _ = std::fs::remove_file(directory.join(LOCAL_HOST_RUNTIME_IDENTITY_FILE));
    if UnixStream::connect(socket_path).is_ok() {
        return Err(format!(
            "previous local Host listener at {} survived SIGKILL",
            socket_path.display()
        )
        .into());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn launch_detached_local_listener(
    arguments: &[OsString],
    socket_path: &Path,
    expected_runtime_path: &Path,
) -> ShimResult<()> {
    use std::os::unix::net::UnixStream;

    const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
    let directory = socket_path
        .parent()
        .ok_or("local Host socket has no parent directory")?;
    let expected_runtime = expected_runtime_path
        .canonicalize()
        .unwrap_or_else(|_| expected_runtime_path.to_path_buf());
    let expected_identity = local_runtime_identity(&expected_runtime)?;
    if UnixStream::connect(socket_path).is_ok() {
        // Only reuse a listener whose recorded fingerprint matches the runtime this
        // process is about to run. Missing or stale identity means an upgraded (or
        // pre-identity) listener, so the socket must be replaced.
        if recorded_runtime_identity(directory).as_deref() == Some(expected_identity.as_str()) {
            return Ok(());
        }
        stop_local_listener(socket_path, directory)?;
    }
    let current_executable = env::current_exe()?;
    let listener_arguments = local_listener_arguments(arguments, socket_path)?;
    let mut command = Command::new(&current_executable);
    command
        .args(&listener_arguments)
        .env(LOCAL_LISTENER_ENV, "1")
        .env(LOCAL_LISTENER_CHILD_ENV, "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    configure_background_command(&mut command);
    let mut child = command.spawn()?;
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        if UnixStream::connect(socket_path).is_ok() {
            return Ok(());
        }
        if let Some(status) = child.try_wait()? {
            return Err(format!("local Host listener exited before readiness: {status}").into());
        }
        if Instant::now() >= deadline {
            stop_detached_listener(&mut child);
            return Err(format!(
                "local Host listener did not become ready at {} within {} seconds",
                socket_path.display(),
                STARTUP_TIMEOUT.as_secs()
            )
            .into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn child_command(
    arguments: &[OsString],
    current_executable: &Path,
    stock_codex_path: &Path,
    desktop_helper: bool,
) -> ShimResult<(Command, ChildMode)> {
    let launcher_managed = env::var_os(LAUNCHER_PID_ENV).is_some();
    let inherited_remote_profile = launcher_managed
        && env::var_os(REMOTE_SSH_MANAGED_ENV).as_deref() == Some(std::ffi::OsStr::new("1"));
    let host_paths = select_host_paths(
        env::var_os(HOST_NODE_PATH_ENV),
        env::var_os(HOST_RUNTIME_PATH_ENV),
        launcher_managed,
        env::var_os(NPM_NODE_PATH_ENV),
        env::var_os(NPM_PACKAGE_ROOT_ENV),
    );
    let remote_proxy_environment =
        if env::var_os(REMOTE_SSH_MANAGED_ENV).as_deref() == Some(std::ffi::OsStr::new("1")) {
            proxy_environment()
        } else {
            Vec::new()
        };
    #[cfg(target_os = "windows")]
    let remote_proxy_environment = if desktop_helper || env::var_os(STOCK_CODEX_PATH_ENV).is_none()
    {
        codexhost_platform::desktop_helper_proxy_environment()
    } else {
        remote_proxy_environment
    };
    if !desktop_helper && should_start_host_runtime(arguments) {
        match host_paths {
            (Some(node_path), Some(runtime_path)) => {
                let node_path =
                    validate_proxy_target(current_executable, &PathBuf::from(node_path))?;
                let runtime_path = canonical_existing_file(&PathBuf::from(runtime_path))?;
                let node_entrypoint = node_entrypoint_path(&runtime_path);
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                if is_local_listener_environment() {
                    let mut command = Command::new(&node_path);
                    command
                        .arg(&node_entrypoint)
                        .args(arguments)
                        .env(STOCK_CODEX_PATH_ENV, stock_codex_path)
                        .env(HOST_NODE_PATH_ENV, &node_path)
                        .env(HOST_RUNTIME_PATH_ENV, &runtime_path)
                        .env_remove(CODEX_CLI_PATH_ENV)
                        .env_remove(REMOTE_SSH_MANAGED_ENV)
                        .env_remove(REMOTE_LISTENER_CHILD_ENV);
                    command.envs(remote_proxy_environment);
                    configure_background_command(&mut command);
                    return Ok((command, ChildMode::LocalListener));
                }
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                if env::var_os(REMOTE_SSH_MANAGED_ENV).as_deref() != Some(std::ffi::OsStr::new("1"))
                    && let Some(data_directory) = env::var_os(DATA_DIRECTORY_ENV).map(PathBuf::from)
                    && local_persistence_enabled(&data_directory)
                {
                    let socket_path = local_host_socket(&data_directory);
                    launch_detached_local_listener(arguments, &socket_path, &runtime_path)?;
                    let mut command = Command::new(&node_path);
                    command
                        .arg(&node_entrypoint)
                        .arg("--codexhost-local-proxy")
                        .arg(&socket_path)
                        .env_remove(CODEX_CLI_PATH_ENV)
                        .env_remove(REMOTE_SSH_MANAGED_ENV)
                        .env_remove(REMOTE_LISTENER_CHILD_ENV)
                        .env_remove(LOCAL_LISTENER_ENV)
                        .env_remove(LOCAL_LISTENER_CHILD_ENV);
                    configure_background_command(&mut command);
                    return Ok((command, ChildMode::LocalProxy));
                }
                let mut command = Command::new(&node_path);
                command
                    .arg(&node_entrypoint)
                    .args(arguments)
                    .env(STOCK_CODEX_PATH_ENV, stock_codex_path)
                    .env(HOST_NODE_PATH_ENV, &node_path)
                    .env(HOST_RUNTIME_PATH_ENV, &runtime_path)
                    .env_remove(CODEX_CLI_PATH_ENV)
                    .env_remove(REMOTE_SSH_MANAGED_ENV)
                    .env_remove(REMOTE_LISTENER_CHILD_ENV);
                if inherited_remote_profile {
                    command.env_remove(DATA_DIRECTORY_ENV);
                }
                command.envs(remote_proxy_environment);
                configure_background_command(&mut command);
                return Ok((command, ChildMode::EphemeralHost));
            }
            (None, None) => {}
            _ => {
                return Err(format!(
                    "{HOST_NODE_PATH_ENV} and {HOST_RUNTIME_PATH_ENV} must be configured together"
                )
                .into());
            }
        }
    }

    let mut command = Command::new(stock_codex_path);
    if desktop_helper {
        // Do not pass launcher/runtime credentials or npm routing back into the
        // stock helper's descendants. The official CLI still performs policy,
        // authentication, and tool approvals using its normal configuration.
        for (name, _) in env::vars_os() {
            if name.to_string_lossy().starts_with("CODEXHOST_") {
                command.env_remove(name);
            }
        }
    }
    command
        .args(arguments)
        .env_remove(CODEX_CLI_PATH_ENV)
        .env_remove(HOST_NODE_PATH_ENV)
        .env_remove(HOST_RUNTIME_PATH_ENV)
        .env_remove(REMOTE_SSH_MANAGED_ENV)
        .env_remove(REMOTE_LISTENER_CHILD_ENV);
    command.envs(remote_proxy_environment);
    configure_background_command(&mut command);
    Ok((command, ChildMode::Stock))
}

/// Resolve the official CLI for both the launcher-managed process tree and
/// Desktop helpers that persist only the standard `CODEX_CLI_PATH`
/// override.
///
/// The launcher-provided path remains authoritative. Discovery requires the
/// exact self override, except for Desktop node_repl's top-level `sandbox` call:
/// it resolves the executable before clearing both CLI overrides from the child.
fn resolve_stock_codex_path(
    current_executable: &Path,
    arguments: &[OsString],
) -> ShimResult<PathBuf> {
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let _ = arguments;
    let stock_codex_path = match env::var_os(STOCK_CODEX_PATH_ENV) {
        Some(configured) => PathBuf::from(configured),
        None => {
            #[cfg(not(any(target_os = "windows", target_os = "macos")))]
            return Err(format!("{STOCK_CODEX_PATH_ENV} is required").into());

            #[cfg(any(target_os = "windows", target_os = "macos"))]
            {
                if let Some(cli_override) = env::var_os(CODEX_CLI_PATH_ENV) {
                    let cli_override = canonical_existing_file(&PathBuf::from(cli_override))?;
                    let current_executable = canonical_existing_file(current_executable)?;
                    if cli_override != current_executable {
                        return Err(format!(
                            "{STOCK_CODEX_PATH_ENV} is required when {CODEX_CLI_PATH_ENV} does not identify the running Shim"
                        )
                        .into());
                    }
                } else if arguments
                    .first()
                    .is_none_or(|argument| argument != "sandbox")
                {
                    return Err(format!("{STOCK_CODEX_PATH_ENV} is required").into());
                }
                discover_desktop_managed_codex_cli().map_err(|error| {
                    format!(
                        "{STOCK_CODEX_PATH_ENV} is unavailable and the Desktop-managed official Codex CLI could not be discovered: {error}"
                    )
                })?
            }
        }
    };
    Ok(validate_proxy_target(
        current_executable,
        &stock_codex_path,
    )?)
}

/// Runs the byte-transparent proxy and emits optional lifecycle observations.
pub fn run_proxy_with_observer(
    arguments: &[OsString],
    observer: &impl ProxyObserver,
) -> ShimResult<i32> {
    let current_executable = env::current_exe()?;
    let stock_codex_path = resolve_stock_codex_path(&current_executable, arguments)?;
    observer.invocation(arguments, &stock_codex_path);

    let started = Instant::now();
    let shutdown_signals = ShutdownSignals::install()?;
    let desktop_caller = desktop_invocation::classify_desktop_caller(&stock_codex_path, arguments);
    let desktop_helper = desktop_caller == desktop_invocation::DesktopCaller::Helper;
    let (mut command, child_mode) = child_command(
        arguments,
        &current_executable,
        &stock_codex_path,
        desktop_helper,
    )?;
    let local_host_runtime = child_mode == ChildMode::EphemeralHost
        && !is_managed_remote_listener(arguments)
        && !is_local_listener_environment()
        && env::var_os(DATA_DIRECTORY_ENV).is_some();
    let mut local_runtime_lease = if local_host_runtime {
        Some(LocalRuntimeLease::acquire(&PathBuf::from(
            env::var_os(DATA_DIRECTORY_ENV).ok_or("CODEXHOST_DATA_DIR is unavailable")?,
        ))?)
    } else {
        None
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = spawn_supervised(&mut command)?;
    let child_id = child.id();
    if let Some(lease) = &mut local_runtime_lease
        && let Err(error) = lease.set_child_process_id(child_id)
    {
        let _ = child.force_terminate();
        let _ = child.wait();
        return Err(error);
    }

    let child_stdin = child
        .take_stdin()
        .ok_or("official CLI stdin is unavailable")?;
    let child_stdout = child
        .take_stdout()
        .ok_or("official CLI stdout is unavailable")?;
    let child_stderr = child
        .take_stderr()
        .ok_or("official CLI stderr is unavailable")?;

    let (stdin_sender, stdin_receiver) = std::sync::mpsc::sync_channel(1);
    let _stdin_pump = thread::spawn(move || {
        let _ = stdin_sender.send(copy_stream(io::stdin().lock(), child_stdin));
    });
    let stdout_pump = thread::spawn(move || copy_stream(child_stdout, io::stdout().lock()));
    let stderr_pump = thread::spawn(move || copy_stream(child_stderr, io::stderr().lock()));

    let outcome = wait_for_child(
        &mut child,
        &shutdown_signals,
        local_host_runtime.then_some(&stdin_receiver),
    )?;
    stdout_pump
        .join()
        .map_err(|_| "official CLI stdout pump panicked")??;
    stderr_pump
        .join()
        .map_err(|_| "official CLI stderr pump panicked")??;
    observer.exit(child_id, &outcome.status, started.elapsed());

    if let Some(signal) = outcome.forwarded_signal {
        eprintln!("codexhost shim: forwarded shutdown signal {signal}");
    }
    if outcome.terminated_descendants {
        eprintln!("codexhost shim: terminated official CLI descendants after root exit");
    }
    if outcome.desktop_input_closed {
        eprintln!("codexhost shim: closed the local Host Runtime after Desktop stdin EOF");
    }
    if outcome.forced {
        eprintln!("codexhost shim: forced official CLI process-group termination after timeout");
    }
    if let Some(signal) = exit_signal(&outcome.status) {
        eprintln!("codexhost shim: official CLI terminated by signal {signal}");
    }
    Ok(if outcome.desktop_input_closed {
        0
    } else {
        outcome.status.code().unwrap_or(1)
    })
}

pub fn run_proxy(arguments: &[OsString]) -> ShimResult<i32> {
    run_proxy_with_observer(arguments, &NoopProxyObserver)
}

pub fn run_from_environment() -> ShimResult<i32> {
    let arguments = env::args_os().skip(1).collect::<Vec<_>>();
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if arguments.first().and_then(|argument| argument.to_str())
        == Some("--codexhost-remote-terminate")
    {
        let lifecycle_arguments = arguments[1..]
            .iter()
            .map(|argument| argument.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        return remote_lifecycle::run_terminate(&lifecycle_arguments);
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if is_local_listener_environment()
        && env::var_os(LOCAL_LISTENER_CHILD_ENV).as_deref() == Some(std::ffi::OsStr::new("1"))
    {
        detach_remote_listener_session()?;
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if env::var_os(REMOTE_SSH_MANAGED_ENV).as_deref() == Some(std::ffi::OsStr::new("1"))
        && is_default_remote_unix_listener(&arguments)
    {
        if env::var_os(REMOTE_LISTENER_CHILD_ENV).as_deref() == Some(std::ffi::OsStr::new("1")) {
            detach_remote_listener_session()?;
        } else {
            return launch_detached_remote_listener(&arguments);
        }
    }
    run_proxy(&arguments)
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use std::path::Path;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use std::time::{Duration, Instant};

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use super::{
        LOCAL_HOST_DIRECTORY, LOCAL_HOST_ENABLED_FILE, LOCAL_HOST_PID_FILE,
        LOCAL_HOST_RUNTIME_FILE, LOCAL_HOST_RUNTIME_IDENTITY_FILE, local_listener_arguments,
        local_persistence_enabled, local_runtime_identity, recorded_runtime_identity,
        stop_local_listener,
    };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use super::{PROCESS_TREE_REFRESH_INTERVAL, ShutdownSignals, process_tree_refresh_due};
    use super::{
        app_server_subcommand_index, is_default_remote_unix_listener, select_host_paths,
        should_start_host_runtime, should_start_host_runtime_for_originator,
    };

    fn arguments(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn refreshes_process_tree_at_platform_interval_and_immediately_after_root_exit() {
        let started = Instant::now();

        assert!(process_tree_refresh_due(None, started, false));
        assert!(!process_tree_refresh_due(
            Some(started),
            started + PROCESS_TREE_REFRESH_INTERVAL - Duration::from_millis(1),
            false,
        ));
        assert!(process_tree_refresh_due(
            Some(started),
            started + PROCESS_TREE_REFRESH_INTERVAL,
            false,
        ));
        assert!(process_tree_refresh_due(
            Some(started),
            started + Duration::from_millis(1),
            true,
        ));
    }

    #[test]
    fn finds_app_server_after_supported_global_options_only() {
        assert_eq!(
            app_server_subcommand_index(&arguments(&[
                "-c",
                "features.code_mode_host=true",
                "--strict-config",
                "app-server",
                "--analytics-default-enabled",
            ])),
            Some(3)
        );
        assert_eq!(
            app_server_subcommand_index(&arguments(&[
                "--config=features.code_mode_host=true",
                "app-server",
            ])),
            Some(1)
        );
        assert_eq!(
            app_server_subcommand_index(&arguments(&["--label", "app-server"])),
            None
        );
        assert_eq!(app_server_subcommand_index(&arguments(&["-c"])), None);
    }

    #[test]
    fn starts_host_runtime_for_servers_but_not_app_server_management_commands() {
        assert!(should_start_host_runtime(&arguments(&[
            "-c",
            "features.code_mode_host=true",
            "app-server",
            "--listen",
            "unix://",
        ])));
        assert!(should_start_host_runtime(&arguments(&[
            "app-server",
            "--analytics-default-enabled",
        ])));
        assert!(!should_start_host_runtime(&arguments(&[
            "app-server",
            "proxy"
        ])));
        assert!(!should_start_host_runtime(&arguments(&[
            "app-server",
            "daemon",
            "start",
        ])));
        assert!(!should_start_host_runtime(&arguments(&[
            "app-server",
            "generate-json-schema",
        ])));
    }

    #[test]
    fn keeps_skysight_memory_app_servers_on_the_stock_codex_cli() {
        assert!(!should_start_host_runtime(&arguments(&[
            "-c",
            "model_provider=\"openai-memgen\"",
            "-c",
            "model_providers.openai-memgen.name=\"OpenAI\"",
            "app-server",
            "--stdio",
        ])));
        assert!(!should_start_host_runtime(&arguments(&[
            "app-server",
            "--analytics-default-enabled",
            "--config=model_provider=openai-memgen",
        ])));

        // A provider definition alone does not select the Skysight memory provider and must not
        // disable the normal Host Runtime route.
        assert!(should_start_host_runtime(&arguments(&[
            "-c",
            "model_providers.openai-memgen.name=\"OpenAI\"",
            "app-server",
            "--stdio",
        ])));
        assert!(should_start_host_runtime(&arguments(&[
            "-c",
            "model_provider=\"openai\"",
            "app-server",
            "--stdio",
        ])));
    }

    #[test]
    fn keeps_internal_codex_auxiliary_app_servers_on_the_stock_cli() {
        let arguments = arguments(&["app-server", "--stdio"]);

        assert!(!should_start_host_runtime_for_originator(
            &arguments,
            Some(std::ffi::OsStr::new("skysight")),
        ));
        assert!(should_start_host_runtime_for_originator(&arguments, None));
        assert!(should_start_host_runtime_for_originator(
            &arguments,
            Some(std::ffi::OsStr::new("")),
        ));
        assert!(should_start_host_runtime_for_originator(
            &arguments,
            Some(std::ffi::OsStr::new("Codex Desktop")),
        ));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn fixture_directory(name: &str) -> std::path::PathBuf {
        let directory =
            std::env::temp_dir().join(format!("codexhost-shim-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        std::fs::create_dir_all(&directory).expect("fixture directory");
        directory
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn runtime_identity_tracks_runtime_contents_not_the_path() {
        let directory = fixture_directory("identity");
        let runtime = directory.join("host-runtime.mjs");
        std::fs::write(&runtime, b"export const version = 1;\n").expect("first runtime");
        let first = local_runtime_identity(&runtime).expect("first identity");
        assert!(first.starts_with("sha256:"));
        assert_eq!(first.len(), "sha256:".len() + 64);
        assert_eq!(local_runtime_identity(&runtime).expect("stable"), first);

        std::fs::write(&runtime, b"export const version = 2;\n").expect("upgraded runtime");
        assert_ne!(local_runtime_identity(&runtime).expect("upgraded"), first);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn recorded_identity_is_absent_until_the_listener_records_one() {
        let directory = fixture_directory("recorded");
        assert_eq!(recorded_runtime_identity(&directory), None);
        std::fs::write(
            directory.join(LOCAL_HOST_RUNTIME_IDENTITY_FILE),
            "  sha256:abc  \n",
        )
        .expect("identity file");
        assert_eq!(
            recorded_runtime_identity(&directory).as_deref(),
            Some("sha256:abc")
        );
        std::fs::write(directory.join(LOCAL_HOST_RUNTIME_IDENTITY_FILE), "\n")
            .expect("blank identity file");
        assert_eq!(recorded_runtime_identity(&directory), None);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn stopping_without_a_socket_clears_stale_listener_records() {
        let directory = fixture_directory("stale");
        let socket = directory.join("app-server.sock");
        for file in [
            LOCAL_HOST_PID_FILE,
            LOCAL_HOST_RUNTIME_FILE,
            LOCAL_HOST_RUNTIME_IDENTITY_FILE,
        ] {
            std::fs::write(directory.join(file), "stale\n").expect("stale record");
        }

        // No socket is listening, so no process is signalled; only records are dropped.
        stop_local_listener(&socket, &directory).expect("stop without a listener");
        assert!(!directory.join(LOCAL_HOST_RUNTIME_FILE).exists());
        assert!(!directory.join(LOCAL_HOST_RUNTIME_IDENTITY_FILE).exists());
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn local_launcher_paths_win_over_remote_profile_bootstrap_paths() {
        let selected = select_host_paths(
            Some(OsString::from("/remote/node")),
            Some(OsString::from("/remote/runtime/host-runtime.mjs")),
            true,
            Some(OsString::from("/local/node")),
            Some(OsString::from("/local/npm-package")),
        );

        assert_eq!(selected.0, Some(OsString::from("/local/node")));
        assert_eq!(
            selected.1,
            Some(
                std::path::PathBuf::from("/local/npm-package")
                    .join("app")
                    .join("host-runtime.mjs")
                    .into_os_string()
            )
        );
    }

    #[test]
    fn classifies_only_the_default_remote_unix_listener_for_detachment() {
        assert!(is_default_remote_unix_listener(&arguments(&[
            "-c",
            "features.code_mode_host=true",
            "app-server",
            "--listen",
            "unix://",
        ])));
        assert!(is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--listen=unix://",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--listen=unix:///tmp/custom.sock",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "proxy",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--stdio",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--stdio",
            "--listen",
            "unix://",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--listen",
            "unix:///tmp/custom.sock",
            "--listen",
            "unix://",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--listen",
            "unix://",
            "--listen=unix://",
        ])));
        assert!(!is_default_remote_unix_listener(&arguments(&[
            "app-server",
            "--listen",
            "unix://",
            "--listen=unix:///tmp/custom.sock",
        ])));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn observe_sigterm(signals: &ShutdownSignals) {
        use nix::sys::signal::{Signal, kill};
        use nix::unistd::Pid;
        use signal_hook::consts::SIGTERM;
        use std::time::{Duration, Instant};

        kill(Pid::this(), Signal::SIGTERM).expect("signal current test process");
        let started = Instant::now();
        let observed = loop {
            if let Some(signal) = signals.pending() {
                break Some(signal);
            }
            if started.elapsed() >= Duration::from_secs(1) {
                break None;
            }
            std::thread::yield_now();
        };
        assert_eq!(observed, Some(SIGTERM));
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn rewrites_local_listener_arguments_with_an_explicit_socket() {
        let arguments = arguments(&[
            "-c",
            "features.code_mode_host=true",
            "app-server",
            "--listen",
            "unix://",
            "--analytics-default-enabled",
            "--stdio",
        ]);
        let rewritten = local_listener_arguments(&arguments, Path::new("/tmp/codexhost.sock"))
            .expect("rewrite local listener arguments");
        let values = rewritten
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            values,
            [
                "-c",
                "features.code_mode_host=true",
                "app-server",
                "--analytics-default-enabled",
                "--listen",
                "unix:///tmp/codexhost.sock",
            ]
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn reads_the_persistent_local_host_marker() {
        let directory = std::env::temp_dir().join(format!(
            "codexhost-shim-local-host-marker-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&directory);
        assert!(!local_persistence_enabled(&directory));
        std::fs::create_dir_all(directory.join(LOCAL_HOST_DIRECTORY)).expect("create marker dir");
        std::fs::write(
            directory
                .join(LOCAL_HOST_DIRECTORY)
                .join(LOCAL_HOST_ENABLED_FILE),
            b"{}\n",
        )
        .expect("write marker");
        assert!(local_persistence_enabled(&directory));
        std::fs::remove_dir_all(&directory).expect("remove marker dir");
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn records_sigterm_in_an_atomic_flag() {
        let signals = ShutdownSignals::install().expect("install shutdown signals");
        observe_sigterm(&signals);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn records_sigterm_after_spawning_a_supervised_child() {
        use std::process::Command;

        let signals = ShutdownSignals::install().expect("install shutdown signals");
        let mut command = Command::new("/usr/bin/true");
        let mut child =
            codexhost_platform::spawn_supervised(&mut command).expect("spawn supervised child");
        let _ = child.wait().expect("wait for child");
        observe_sigterm(&signals);
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn records_sigterm_while_a_supervised_child_is_running() {
        use std::process::Command;

        let signals = ShutdownSignals::install().expect("install shutdown signals");
        let mut command = Command::new("/bin/sleep");
        command.arg("30");
        let mut child =
            codexhost_platform::spawn_supervised(&mut command).expect("spawn supervised child");
        observe_sigterm(&signals);
        child.force_terminate().expect("terminate child");
        let _ = child.wait().expect("wait for child");
    }
}
