use rudder_server_foundation_core::{
    PublicIngressConfig, ServerConfig, ServerRuntime, init_tracing,
};
use std::io::{self, Write};
use tokio::sync::oneshot;

#[tokio::main]
async fn main() {
    init_tracing();
    if let Err(error) = run().await {
        eprintln!("rudder-server-foundation failed: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let config = ServerConfig::from_env()?;
    let ingress_config = PublicIngressConfig::from_env()?;
    let shutdown_signals = install_shutdown_signals()?;
    let launcher = watch_launcher_disconnect()?;
    let reconcile_startup_workspace_services =
        std::env::var("RUDDER_NATIVE_RECONCILE_STARTUP_WORKSPACE_SERVICES").as_deref()
            == Ok("true");
    let runtime = ServerRuntime::bind(config)?;
    let mut startup = serde_json::to_value(runtime.startup_receipt())?;
    if reconcile_startup_workspace_services {
        startup["startupWorkspaceServicesReconciled"] =
            serde_json::to_value(runtime.reconcile_startup_workspace_services().await)?;
    }
    let public = ingress_config
        .map(|config| runtime.bind_public_ingress(config))
        .transpose()?;
    if let Some(public) = public.as_ref() {
        startup["publicIngress"] = public.startup_receipt();
    }
    let startup_reported = write_receipt(&serde_json::to_string(&startup)?)?;

    let control = runtime.control();
    let public_control = public.as_ref().map(|runtime| runtime.control());
    let mut public_task = public.map(|runtime| tokio::spawn(async move { runtime.run().await }));
    let mut server_task = tokio::spawn(async move { runtime.run().await });
    tokio::select! {
        result = &mut server_task => {
            control.begin_shutdown();
            if let Some(public_control) = &public_control { public_control.stop(true).await; }
            if let Some(public_task) = &mut public_task { public_task.await??; }
            result??;
        }
        result = async {
            match &mut public_task {
                Some(task) => task.await,
                None => std::future::pending().await,
            }
        } => {
            control.shutdown().await;
            server_task.await??;
            result??;
        }
        reason = shutdown_reason(shutdown_signals, launcher, startup_reported) => {
            control.begin_shutdown();
            if let Some(public_control) = &public_control { public_control.stop(true).await; }
            control.shutdown().await;
            server_task.await??;
            if let Some(public_task) = &mut public_task { public_task.await??; }
            if reason != "launcher_disconnected" {
                write_receipt(&serde_json::to_string(&ServerRuntime::shutdown_receipt(reason))?)?;
            }
        }
    }
    Ok(())
}

fn write_receipt(receipt: &str) -> io::Result<bool> {
    let mut stdout = io::stdout().lock();
    match writeln!(stdout, "{receipt}").and_then(|()| stdout.flush()) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(false),
        Err(error) => Err(error),
    }
}

fn watch_launcher_disconnect() -> io::Result<Option<oneshot::Receiver<()>>> {
    if !std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--exit-with-launcher")
    {
        return Ok(None);
    }

    let (notify, disconnected) = oneshot::channel();
    // A detached reader lets an ordinary signal shut down even with stdin open.
    std::thread::Builder::new()
        .name("foundation-launcher-pipe".into())
        .spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
            let _ = notify.send(());
        })?;
    Ok(Some(disconnected))
}

async fn shutdown_reason(
    signals: ShutdownSignals,
    launcher: Option<oneshot::Receiver<()>>,
    startup_reported: bool,
) -> &'static str {
    if !startup_reported {
        return "launcher_disconnected";
    }
    tokio::select! {
        reason = shutdown_signal(signals) => reason,
        () = async {
            if let Some(disconnected) = launcher {
                let _ = disconnected.await;
            } else {
                std::future::pending().await
            }
        } => "launcher_disconnected",
    }
}

#[cfg(unix)]
struct ShutdownSignals {
    terminate: tokio::signal::unix::Signal,
    interrupt: tokio::signal::unix::Signal,
}

#[cfg(not(unix))]
struct ShutdownSignals;

#[cfg(unix)]
fn install_shutdown_signals() -> io::Result<ShutdownSignals> {
    use tokio::signal::unix::{SignalKind, signal};
    Ok(ShutdownSignals {
        terminate: signal(SignalKind::terminate())?,
        interrupt: signal(SignalKind::interrupt())?,
    })
}

#[cfg(not(unix))]
fn install_shutdown_signals() -> io::Result<ShutdownSignals> {
    Ok(ShutdownSignals)
}

#[cfg(unix)]
async fn shutdown_signal(mut signals: ShutdownSignals) -> &'static str {
    tokio::select! {
        _ = signals.interrupt.recv() => "ctrl_c",
        _ = signals.terminate.recv() => "sigterm",
    }
}

#[cfg(not(unix))]
async fn shutdown_signal(_signals: ShutdownSignals) -> &'static str {
    let _ = tokio::signal::ctrl_c().await;
    "ctrl_c"
}
