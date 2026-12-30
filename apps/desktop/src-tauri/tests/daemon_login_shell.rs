#![cfg(unix)]
//! End-to-end checks for the desktop binary's `river-pilot daemon run`
//! login-shell `PATH` resolution:
//! - finds `gh` from a folder added only by the user's login shell when the
//!   daemon starts with a minimal inherited `PATH` (as launchd starts it);
//! - falls back cleanly to the inherited `PATH` without delaying daemon start
//!   or breaking commands when the login shell fails or hangs.
#![allow(
    clippy::disallowed_methods,
    reason = "tests start the programs they test directly"
)]

use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    time::{Duration, Instant},
};

use river_pilot_harness::fixture::executable;
use serde_json::Value;

/// The test's own bound on what it waits for, never a limit of the code.
const START_WAIT: Duration = Duration::from_secs(15);

fn find_system_bash() -> PathBuf {
    for candidate in ["/bin/bash", "/usr/bin/bash"] {
        let path = Path::new(candidate);
        if path.is_file() {
            return path.to_path_buf();
        }
    }
    panic!("neither /bin/bash nor /usr/bin/bash exists");
}

fn find_system_sleep() -> PathBuf {
    for candidate in ["/bin/sleep", "/usr/bin/sleep"] {
        let path = Path::new(candidate);
        if path.is_file() {
            return path.to_path_buf();
        }
    }
    panic!("neither /bin/sleep nor /usr/bin/sleep exists");
}

fn make_minimal_bin(dir: &Path) {
    fs_err::create_dir_all(dir).unwrap();
    // Wrap the host's bash with `--noprofile` when invoked as `bash -lc` so
    // host `/etc/profile` files that reset PATH (e.g. Debian/Ubuntu) cannot
    // overwrite the fixture's controlled PATH during `daemon cli exec`.
    let system_bash = find_system_bash();
    executable(
        &dir.join("bash"),
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"-lc\" ]; then\n\
               shift\n\
               exec '{}' --noprofile -c \"$@\"\n\
             fi\n\
             exec '{}' --noprofile \"$@\"\n",
            system_bash.display(),
            system_bash.display(),
        ),
    )
    .unwrap();
}

fn write_fake_gh(dir: &Path, version: &str, login: &str) {
    fs_err::create_dir_all(dir).unwrap();
    executable(
        &dir.join("gh"),
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then\n\
               printf 'gh version {version} (2026-12-28)\\n'\n\
               exit 0\n\
             fi\n\
             if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ]; then\n\
               printf '[{{\"state\":\"success\",\"login\":\"{login}\"}}]\\n'\n\
               exit 0\n\
             fi\n\
             exit 1\n"
        ),
    )
    .unwrap();
}

fn isolated_cmd(home: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_river-pilot"));
    river_pilot_harness::fixture::without_profile(&mut cmd);
    cmd.args(args)
        .env("HOME", home)
        .env("RIVER_PILOT_BACKGROUND", "1")
        .env("RIVER_PILOT_TEST_HOME", home)
        .env("RIVER_PILOT_TEST_USER_RUNTIME_DIR", home.join("no-runtime"))
        .env_remove("RIVER_PILOT_TEST_MODE")
        .env_remove("XDG_DATA_HOME")
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("XDG_STATE_HOME")
        .env_remove("XDG_RUNTIME_DIR")
        .env_remove("DBUS_SESSION_BUS_ADDRESS")
        .env_remove("RIVER_PILOT_CLI")
        .env_remove("RIVER_PILOT_DEV")
        .env_remove("RIVER_PILOT_DAEMON_LOG")
        .env_remove("APPIMAGE");
    cmd
}

struct RunningDaemon {
    home: PathBuf,
    socket: PathBuf,
    stderr_log: PathBuf,
    child: Child,
}

impl RunningDaemon {
    fn spawn(home: &Path, path: &OsStr, shell: &Path) -> Self {
        let config_dir = home.join(".config/river-pilot");
        fs_err::create_dir_all(&config_dir).unwrap();
        fs_err::write(config_dir.join("config.toml"), "keepAwake = false\n").unwrap();

        let dirs_out = isolated_cmd(home, &["daemon", "dirs"])
            .output()
            .expect("resolving isolated daemon dirs");
        assert!(
            dirs_out.status.success(),
            "daemon dirs failed ({}): {}",
            dirs_out.status,
            String::from_utf8_lossy(&dirs_out.stderr)
        );
        let dirs: Value = serde_json::from_slice(&dirs_out.stdout).expect("valid dirs JSON");
        let socket = PathBuf::from(dirs["socket"].as_str().expect("socket path in dirs"));

        let stderr_log = home.join("daemon-stderr.log");
        let stderr_file = fs_err::File::create(&stderr_log).expect("creating daemon stderr log");

        let mut cmd = isolated_cmd(home, &["daemon", "run"]);
        cmd.env("PATH", path)
            .env("SHELL", shell)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::from(stderr_file.into_parts().0));
        let child = cmd.spawn().expect("starting river-pilot daemon run");
        Self {
            home: home.to_path_buf(),
            socket,
            stderr_log,
            child,
        }
    }

    fn stderr_contents(&self) -> String {
        fs_err::read_to_string(&self.stderr_log).unwrap_or_default()
    }

    fn wait_running(&mut self, limit: Duration) -> Duration {
        let started = Instant::now();
        while started.elapsed() < limit {
            if let Some(status) = self.child.try_wait().unwrap() {
                panic!(
                    "river-pilot daemon run exited early with {status}\nstderr:\n{}",
                    self.stderr_contents()
                );
            }
            if let Ok(status) = river_pilot_daemon::control::call(&self.socket, "status")
                && status["pid"].as_u64() == Some(u64::from(self.child.id()))
            {
                return started.elapsed();
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!(
            "river-pilot daemon run was not ready within {limit:?} (home={}, socket={})\nstderr:\n{}",
            self.home.display(),
            self.socket.display(),
            self.stderr_contents()
        );
    }

    fn cli_json(&self, args: &[&str]) -> Value {
        let mut full = vec!["daemon", "cli", "--json"];
        full.extend_from_slice(args);
        let output = isolated_cmd(&self.home, &full)
            .output()
            .expect("running daemon cli");
        assert!(
            output.status.success(),
            "daemon cli {args:?} failed ({}): stdout={} stderr={}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
            panic!(
                "invalid JSON from daemon cli {args:?} ({error}): stdout={}",
                String::from_utf8_lossy(&output.stdout)
            )
        })
    }

    fn cli_exec(&self, command: &str) -> Output {
        isolated_cmd(&self.home, &["daemon", "cli", "exec", "--", command])
            .output()
            .expect("running daemon cli exec")
    }
}

impl Drop for RunningDaemon {
    fn drop(&mut self) {
        // Signal directly from this live parent process (never via a one-shot
        // `kill` subprocess, which `stop_signal` rejects once it exits before
        // its ancestry can be inspected).
        if let Ok(raw) = i32::try_from(self.child.id())
            && let Some(pid) = rustix::process::Pid::from_raw(raw)
        {
            let _ = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn desktop_daemon_run_finds_gh_from_login_shell_with_minimal_path() {
    let sandbox = tempfile::Builder::new()
        .prefix("rp-ls-")
        .tempdir_in("/tmp")
        .unwrap();
    let home = sandbox.path().join("home");
    let minimal_bin = sandbox.path().join("min-bin");
    let login_bin = sandbox.path().join("login-bin");
    fs_err::create_dir_all(&home).unwrap();
    make_minimal_bin(&minimal_bin);
    write_fake_gh(&login_bin, "9.8.7-login-shell", "login-shell-user");

    let shell = sandbox.path().join("login-shell");
    executable(
        &shell,
        format!(
            "#!/bin/sh\n\
             case \"$1\" in\n\
               -lc)\n\
                 shift\n\
                 export PATH='{}':\"$PATH\"\n\
                 exec /bin/sh -c \"$1\"\n\
                 ;;\n\
               *)\n\
                 exit 2\n\
                 ;;\n\
             esac\n",
            login_bin.display()
        ),
    )
    .unwrap();

    let mut daemon = RunningDaemon::spawn(&home, minimal_bin.as_os_str(), &shell);
    daemon.wait_running(START_WAIT);

    let status = daemon.cli_json(&["backend", "github_cli_status"]);
    assert_eq!(status["state"], "connected", "unexpected status: {status}");
    assert_eq!(status["version"], "9.8.7-login-shell", "{status}");
    assert_eq!(status["login"], "login-shell-user", "{status}");
    assert_eq!(
        status["path"].as_str().map(Path::new),
        Some(login_bin.join("gh").as_path()),
        "{status}"
    );

    let exec_out = daemon.cli_exec("gh --version");
    assert!(
        exec_out.status.success(),
        "daemon cli exec failed ({}): stdout={} stderr={}",
        exec_out.status,
        String::from_utf8_lossy(&exec_out.stdout),
        String::from_utf8_lossy(&exec_out.stderr)
    );
    assert!(
        String::from_utf8_lossy(&exec_out.stdout).contains("gh version 9.8.7-login-shell"),
        "unexpected exec stdout: {}",
        String::from_utf8_lossy(&exec_out.stdout)
    );
}

#[test]
fn desktop_daemon_run_falls_back_without_delaying_startup_when_login_shell_fails_or_hangs() {
    // 1) Failing login shell falls back immediately to the inherited PATH.
    {
        let sandbox = tempfile::Builder::new()
            .prefix("rp-ls-fail-")
            .tempdir_in("/tmp")
            .unwrap();
        let home = sandbox.path().join("home");
        let fallback_bin = sandbox.path().join("fallback-bin");
        fs_err::create_dir_all(&home).unwrap();
        make_minimal_bin(&fallback_bin);
        write_fake_gh(&fallback_bin, "1.2.3-fallback", "fallback-user");

        let broken_shell = sandbox.path().join("broken-shell");
        let calls = sandbox.path().join("broken-calls");
        executable(
            &broken_shell,
            format!(
                "#!/bin/sh\necho call >> '{}'\necho broken >&2\nexit 7\n",
                calls.display()
            ),
        )
        .unwrap();

        let mut daemon = RunningDaemon::spawn(&home, fallback_bin.as_os_str(), &broken_shell);
        daemon.wait_running(START_WAIT);

        let status = daemon.cli_json(&["backend", "github_cli_status"]);
        assert_eq!(status["state"], "connected", "{status}");
        assert_eq!(status["version"], "1.2.3-fallback", "{status}");
        assert_eq!(status["login"], "fallback-user", "{status}");
        let exec_out = daemon.cli_exec("gh --version");
        assert!(exec_out.status.success(), "{exec_out:?}");
        assert_eq!(
            fs_err::read_to_string(&calls)
                .unwrap_or_default()
                .lines()
                .count(),
            1,
            "broken login shell should be probed once and cached as fallback"
        );
    }

    // 2) Hanging login shell never delays daemon startup, falls back cleanly,
    //    and caches the fallback so later commands do not wait again.
    {
        let sandbox = tempfile::Builder::new()
            .prefix("rp-ls-hang-")
            .tempdir_in("/tmp")
            .unwrap();
        let home = sandbox.path().join("home");
        let fallback_bin = sandbox.path().join("fallback-bin");
        fs_err::create_dir_all(&home).unwrap();
        make_minimal_bin(&fallback_bin);
        write_fake_gh(&fallback_bin, "1.2.3-fallback", "fallback-user");

        let hanging_shell = sandbox.path().join("hanging-shell");
        let calls = sandbox.path().join("hanging-calls");
        executable(
            &hanging_shell,
            format!(
                "#!/bin/sh\necho call >> '{}'\nexec '{}' 30\n",
                calls.display(),
                find_system_sleep().display()
            ),
        )
        .unwrap();

        let mut daemon = RunningDaemon::spawn(&home, fallback_bin.as_os_str(), &hanging_shell);
        // Daemon must bind and answer status before the 5 s probe deadline.
        let ready_in = daemon.wait_running(Duration::from_millis(4500));
        assert!(
            ready_in < Duration::from_millis(4500),
            "hanging login shell delayed daemon startup: {ready_in:?}"
        );

        let first_started = Instant::now();
        let status = daemon.cli_json(&["backend", "github_cli_status"]);
        assert!(
            first_started.elapsed() < Duration::from_secs(10),
            "hanging login shell blocked command too long: {:?}",
            first_started.elapsed()
        );
        assert_eq!(status["state"], "connected", "{status}");
        assert_eq!(status["version"], "1.2.3-fallback", "{status}");
        assert_eq!(status["login"], "fallback-user", "{status}");

        let second_started = Instant::now();
        let exec_out = daemon.cli_exec("gh --version");
        assert!(
            second_started.elapsed() < Duration::from_secs(2),
            "cached fallback should not retry the hanging login shell: {:?}",
            second_started.elapsed()
        );
        assert!(
            exec_out.status.success(),
            "daemon cli exec failed after fallback: {}",
            String::from_utf8_lossy(&exec_out.stderr)
        );
        assert!(
            String::from_utf8_lossy(&exec_out.stdout).contains("gh version 1.2.3-fallback"),
            "{}",
            String::from_utf8_lossy(&exec_out.stdout)
        );
        assert_eq!(
            fs_err::read_to_string(&calls)
                .unwrap_or_default()
                .lines()
                .count(),
            1,
            "hanging login shell should be probed once and cached as fallback"
        );
    }
}
