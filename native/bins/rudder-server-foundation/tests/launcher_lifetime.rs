use serde_json::Value;
use std::{
    io::{BufRead, BufReader},
    net::{SocketAddr, TcpListener, TcpStream},
    process::{Child, Command, ExitStatus, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(5);

struct Foundation {
    child: Child,
    stdout: mpsc::Receiver<String>,
}

impl Foundation {
    fn start(upstream: SocketAddr, exit_with_launcher: bool) -> (Self, [SocketAddr; 2]) {
        let mut command = Command::new(env!("CARGO_BIN_EXE_rudder-server-foundation"));
        command.env_clear();
        // Winsock needs the Windows system directory when the test clears the environment.
        #[cfg(windows)]
        for name in ["SystemRoot", "WINDIR"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        command
            .env("RUDDER_NATIVE_LISTEN", "127.0.0.1:0")
            .env("RUDDER_NATIVE_PUBLIC_LISTEN", "127.0.0.1:0")
            .env("RUDDER_NATIVE_NODE_UPSTREAM", format!("http://{upstream}"))
            .env("RUDDER_NATIVE_DATABASE_REQUIRED", "false")
            .env(
                "RUDDER_NATIVE_ACTOR_ENVELOPE_KEY",
                "launcher-actor-key-0123456789abcdef",
            )
            .env(
                "RUDDER_NATIVE_INGRESS_AUTH_KEY",
                "launcher-ingress-key-0123456789abcdef",
            )
            .env("RUDDER_NATIVE_IDENTITY_AUTH_MODE", "required")
            .env(
                "RUDDER_NATIVE_IDENTITY_ASSERTION_KEY",
                "launcher-identity-key-0123456789abcdef",
            )
            .env(
                "RUDDER_NATIVE_AGENT_JWT_SECRET",
                "launcher-agent-jwt-test-secret",
            )
            .env("RUDDER_NATIVE_AGENT_JWT_ISSUER", "rudder")
            .env("RUDDER_NATIVE_AGENT_JWT_AUDIENCE", "rudder-api")
            .env("RUDDER_NATIVE_LOCAL_IMPLICIT", "false")
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        if exit_with_launcher {
            command.arg("--exit-with-launcher").stdin(Stdio::piped());
        }

        let mut child = command.spawn().expect("start Foundation");
        let stdout = child.stdout.take().unwrap();
        let (send, receive) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        let foundation = Self {
            child,
            stdout: receive,
        };
        let startup = foundation.receipt();
        let listeners = [&startup, &startup["publicIngress"]].map(|listener| {
            let address = listener["boundAddr"].as_str().unwrap().parse().unwrap();
            assert!(TcpStream::connect_timeout(&address, TIMEOUT).is_ok());
            address
        });
        (foundation, listeners)
    }

    fn receipt(&self) -> Value {
        serde_json::from_str(
            &self
                .stdout
                .recv_timeout(TIMEOUT)
                .expect("Foundation receipt"),
        )
        .expect("valid receipt JSON")
    }

    fn wait_for_exit(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait().expect("poll Foundation status") {
                return Some(status);
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Foundation {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
fn launcher_disconnect_releases_both_listeners() {
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    let (mut foundation, listeners) = Foundation::start(upstream.local_addr().unwrap(), true);
    drop(foundation.child.stdin.take().expect("launcher pipe"));
    assert!(
        foundation
            .wait_for_exit(TIMEOUT)
            .expect("Foundation exits on EOF")
            .success()
    );
    assert_eq!(
        foundation.stdout.recv_timeout(TIMEOUT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    );
    for address in listeners {
        assert!(TcpStream::connect_timeout(&address, TIMEOUT).is_err());
    }
}

#[test]
fn standalone_foundation_does_not_require_stdin() {
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    let (mut foundation, listeners) = Foundation::start(upstream.local_addr().unwrap(), false);
    assert!(
        foundation
            .wait_for_exit(Duration::from_millis(150))
            .is_none()
    );
    for address in listeners {
        assert!(TcpStream::connect_timeout(&address, TIMEOUT).is_ok());
    }
}

#[cfg(unix)]
#[test]
fn sigterm_shuts_down_with_the_launcher_pipe_open() {
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    let (mut foundation, _) = Foundation::start(upstream.local_addr().unwrap(), true);
    let writer = foundation.child.stdin.take().unwrap();
    // libc::kill takes the PID of the child this test just spawned.
    let signal = unsafe { libc::kill(foundation.child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(signal, 0);
    assert!(
        foundation
            .wait_for_exit(TIMEOUT)
            .expect("Foundation exits on SIGTERM")
            .success()
    );
    assert_eq!(foundation.receipt()["reason"], "sigterm");
    drop(writer);
}
