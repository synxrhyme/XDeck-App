// XDeck service: a small tray program that
//   - holds the XDeck's COM port open (no other program can take it while it runs),
//   - runs the PC-side button actions (open program/file, run command, play sound),
//   - bridges the Electron app to the device over the named pipe \\.\pipe\xdeck.
// Protocol: see README.md next to Cargo.toml.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(windows)]
mod actions;
#[cfg(windows)]
mod device;
#[cfg(windows)]
mod hub;
#[cfg(windows)]
mod job;
#[cfg(windows)]
mod log;
#[cfg(windows)]
mod settings;
#[cfg(windows)]
mod tray;

#[cfg(windows)]
fn main() {
    use std::sync::Arc;

    log::init();
    log::info(&format!("xdeck-service {} starting, exe {:?}", env!("CARGO_PKG_VERSION"), std::env::current_exe().ok()));

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");

    // Only one service per user: the first pipe instance is the lock.
    let first_pipe = match rt.block_on(async { hub::create_first_pipe() }) {
        Ok(pipe) => pipe,
        Err(err) => {
            log::info(&format!("another xdeck-service is already running ({err}), exiting"));
            return;
        }
    };

    let settings = settings::Settings::load();
    settings.apply_autostart();

    let ui = tray::UiHandle::for_current_thread();
    let audio = actions::Audio::start();
    let shared = Arc::new(hub::Shared::new(ui.clone(), audio, settings.lang.clone()));

    device::start(shared.clone());
    rt.spawn(hub::serve(shared.clone(), first_pipe));

    tray::run(shared.clone(), settings);   // blocks until "Quit"
    shared.stop_all_tests();
    log::info("xdeck-service stopped");
    drop(rt);
    std::process::exit(0);         // the device thread may sit in a blocking read
}

#[cfg(not(windows))]
fn main() {
    eprintln!("xdeck-service only runs on Windows.");
}
