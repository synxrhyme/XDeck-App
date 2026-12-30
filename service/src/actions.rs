// PC-side button actions: open a program or file, run a command, play a sound.
// Keybinds are not handled here: the XDeck types them itself over USB-HID.
//
// actions.json (in %APPDATA%\XDeck) maps button numbers to { type, value, ... }, e.g.
//   { "1": { "type": "app", "value": "C:\\Windows\\notepad.exe" }, "2": { "type": "keybind" } }
// The service owns the file; the app reads and writes it through the pipe (service-get/set-actions).
use crate::hub::Shared;
use crate::job::{Job, CREATE_SUSPENDED};
use serde_json::{Map, Value};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::io::{BufRead, Read};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// A test run sends at most this much output to the app.
const OUTPUT_MAX: usize = 64 * 1024;
/// How long a test run waits for the rest of the output after the command has ended.
const DRAIN_MS: u64 = 300;

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    App(String),
    /// Runs in the background, or with `window` in a cmd window that stays open.
    Command { cmd: String, window: bool },
    Sound(String),
}

impl Action {
    /// None for keybinds (run on the device), unknown types and empty values.
    pub fn from_json(v: &Value) -> Option<Action> {
        let value = v["value"].as_str().unwrap_or("").trim().to_owned();
        if value.is_empty() {
            return None;
        }
        match v["type"].as_str()? {
            "app" => Some(Action::App(value)),
            "command" => Some(Action::Command { cmd: value, window: v["window"].as_bool().unwrap_or(false) }),
            "sound" => Some(Action::Sound(value)),
            _ => None,
        }
    }
}

pub struct Actions {
    all: Map<String, Value>,
}

impl Actions {
    pub fn load() -> Self {
        let all = std::fs::read_to_string(crate::settings::actions_path())
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        Actions { all }
    }

    pub fn all(&self) -> Value {
        Value::Object(self.all.clone())
    }

    pub fn get(&self, btn: u64) -> Option<Action> {
        Action::from_json(self.all.get(&btn.to_string())?)
    }

    /// Replaces all actions and writes actions.json. False if `value` is no object or writing failed.
    pub fn set(&mut self, value: Value) -> bool {
        let Value::Object(all) = value else { return false };
        let text = serde_json::to_string_pretty(&all).unwrap();
        let path = crate::settings::actions_path();
        let tmp = path.with_extension("json.tmp");
        let written = std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, &path));
        if let Err(err) = written {
            crate::log::info(&format!("saving actions.json failed: {err}"));
            return false;
        }
        self.all = all;
        true
    }
}

/// Runs the action off the caller's thread; failures end up in the log and as a Windows notification.
pub fn run(shared: Arc<Shared>, btn: u64, action: Action) {
    crate::log::info(&format!("button {btn}: {action:?}"));
    std::thread::spawn(move || {
        let result = match &action {
            Action::App(path) => open(path),
            Action::Command { cmd, window: false } => command(cmd),
            Action::Command { cmd, window: true } => command_window(cmd),
            Action::Sound(path) => {
                let shared2 = shared.clone();
                shared.audio.play(PathBuf::from(path), Box::new(move |result| {
                    if let Err(err) = result {
                        report(&shared2, btn, &err);
                    }
                }));
                Ok(())
            }
        };
        if let Err(err) = result {
            report(&shared, btn, &err);
        }
    });
}

/// What a test run reports: output while it runs, then exactly one `Done`.
pub enum TestEvent {
    Output(String),
    /// Exit code (background commands only), or why the action could not be started.
    Done(Result<Option<i32>, String>),
}

/// Runs the action once for the editor's test button. Unlike `run`, the outcome goes to `on_event`
/// (the app shows it) instead of a Windows notification. A background command runs in `job`, which can stop it.
pub fn test(shared: Arc<Shared>, action: Action, job: Arc<Job>, on_event: impl Fn(TestEvent) + Send + 'static) {
    crate::log::info(&format!("test: {action:?}"));
    std::thread::spawn(move || match &action {
        Action::App(path) => on_event(TestEvent::Done(open(path).map(|_| None))),
        Action::Command { cmd, window: true } => on_event(TestEvent::Done(command_window(cmd).map(|_| None))),
        Action::Command { cmd, window: false } => {
            let result = command_with_output(cmd, &job, |text| on_event(TestEvent::Output(text)));
            on_event(TestEvent::Done(result.map(Some)));
        }
        Action::Sound(path) => shared.audio.play(
            PathBuf::from(path),
            Box::new(move |result| on_event(TestEvent::Done(result.map(|_| None)))),
        ),
    });
}

fn report(shared: &Shared, btn: u64, err: &str) {
    crate::log::info(&format!("button {btn} failed: {err}"));
    let title = if shared.lang == "en" {
        format!("XDeck: action of key {btn} failed")
    } else {
        format!("XDeck: Aktion von Taste {btn} fehlgeschlagen")
    };
    let _ = notify_rust::Notification::new().summary(&title).body(err).show();
}

fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// Opens a program, shortcut, document or URL like a double click in Explorer.
pub fn open(target: &str) -> Result<(), String> {
    open_with(target, "")
}

/// Like `open`, with a command line for programs ("" for none).
pub fn open_with(target: &str, args: &str) -> Result<(), String> {
    let target = target.trim_matches('"');
    let path = Path::new(target);
    let is_url = target.contains("://");
    if !is_url && !path.exists() {
        return Err(format!("not found: {target}"));
    }
    // Programs often expect to start in their own folder.
    shell_execute(target, args, if is_url { None } else { path.parent() })
}

fn shell_execute(target: &str, args: &str, dir: Option<&Path>) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let dir = dir.map(|d| wide(d.as_os_str()));
    let verb = wide("open".as_ref());
    let file = wide(target.as_ref());
    let params = wide(args.as_ref());

    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            if args.is_empty() { std::ptr::null() } else { params.as_ptr() },
            dir.as_ref().map_or(std::ptr::null(), |d| d.as_ptr()),
            SW_SHOWNORMAL,
        )
    } as isize;
    if result > 32 { Ok(()) } else { Err(format!("cannot open {target} (code {result})")) }
}

/// Runs the text through cmd.exe without a console window, like the Run dialog would with "cmd /c".
fn command(cmd: &str) -> Result<(), String> {
    cmd_exe(cmd)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("{cmd}: {err}"))
}

/// Runs the text in a cmd window in the user's folder. The window stays open (/K), so the output can be read.
/// Not through std::process: the window would inherit the service's own (empty) output and stay blank.
fn command_window(cmd: &str) -> Result<(), String> {
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let exe = std::env::var("ComSpec").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".into());
    shell_execute(&exe, &format!("/D /S /K \"{cmd}\""), home.as_deref())
}

fn cmd_exe(cmd: &str) -> std::process::Command {
    let mut process = std::process::Command::new("cmd.exe");
    process
        .raw_arg(format!("/D /S /C \"{cmd}\""))   // /S: cmd strips exactly the outer quotes, the rest stays as typed
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null());
    process
}

/// Like `command`, but waits for the end, hands stdout and stderr on line by line and returns the exit code.
fn command_with_output(cmd: &str, job: &Job, on_output: impl Fn(String)) -> Result<i32, String> {
    let mut child = cmd_exe(cmd)
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|err| format!("{cmd}: {err}"))?;
    job.start(&mut child).map_err(|err| format!("{cmd}: {err}"))?;

    let (tx, rx) = channel::<String>();
    forward_lines(child.stdout.take().unwrap(), tx.clone());
    forward_lines(child.stderr.take().unwrap(), tx);

    let mut sent = 0;
    let mut exit: Option<(i32, Instant)> = None;
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(text) if sent < OUTPUT_MAX => {
                sent += text.len();
                on_output(if sent < OUTPUT_MAX { text } else { text + "[...]\n" });
            }
            Ok(_) => {}
            Err(RecvTimeoutError::Timeout) => {}
            // both pipes closed: nothing more to come, only the exit code is missing
            Err(RecvTimeoutError::Disconnected) => {
                return child.wait().map(|s| s.code().unwrap_or(-1)).map_err(|err| format!("{cmd}: {err}"));
            }
        }
        if exit.is_none() {
            if let Some(status) = child.try_wait().map_err(|err| format!("{cmd}: {err}"))? {
                exit = Some((status.code().unwrap_or(-1), Instant::now()));
            }
        }
        // A program left running by the command ("start notepad") inherits the pipes and keeps them open:
        // don't wait for it, the command itself is done.
        if let Some((code, at)) = exit {
            if at.elapsed() >= Duration::from_millis(DRAIN_MS) {
                return Ok(code);
            }
        }
    }
}

/// Reads until the pipe closes, even when nobody listens any more: a full pipe would block the program.
fn forward_lines(pipe: impl Read + Send + 'static, tx: Sender<String>) {
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(pipe);
        let mut line = Vec::new();
        loop {
            line.clear();
            match (&mut reader).take(8192).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {
                    let _ = tx.send(decode(&line));
                }
            }
        }
    });
}

/// Console programs write UTF-8 or the OEM code page (850 on a German Windows).
fn decode(bytes: &[u8]) -> String {
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_OEMCP};

    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_owned();
    }
    let mut buf = vec![0u16; bytes.len()];   // a code page never needs more UTF-16 units than bytes
    let len = unsafe {
        MultiByteToWideChar(CP_OEMCP, 0, bytes.as_ptr(), bytes.len() as i32, buf.as_mut_ptr(), buf.len() as i32)
    };
    String::from_utf16_lossy(&buf[..len.max(0) as usize])
}

/// Called once: the sound started, or why it could not be played.
type OnStarted = Box<dyn FnOnce(Result<(), String>) + Send>;

/// Sound output on its own thread (the audio stream must stay on one thread).
/// Sounds overlap; the output device is opened on first use and reopened after an error.
pub struct Audio {
    tx: Sender<(PathBuf, OnStarted)>,
}

impl Audio {
    pub fn start() -> Self {
        let (tx, rx) = channel::<(PathBuf, OnStarted)>();
        std::thread::Builder::new()
            .name("audio".into())
            .spawn(move || {
                let mut sink: Option<rodio::MixerDeviceSink> = None;
                for (path, on_started) in rx {
                    if sink.is_none() {
                        match rodio::DeviceSinkBuilder::open_default_sink() {
                            Ok(mut s) => {
                                s.log_on_drop(false);
                                sink = Some(s);
                            }
                            Err(err) => {
                                on_started(Err(format!("no audio output: {err}")));
                                continue;
                            }
                        }
                    }
                    let played = std::fs::File::open(&path)
                        .map_err(|err| format!("{}: {err}", path.display()))
                        .and_then(|file| {
                            rodio::play(sink.as_ref().unwrap().mixer(), std::io::BufReader::new(file))
                                .map_err(|err| format!("{}: {err}", path.display()))
                        });
                    match played {
                        Ok(player) => {
                            player.detach();
                            on_started(Ok(()));
                        }
                        Err(err) => {
                            sink = None;   // maybe the output device went away: reopen next time
                            on_started(Err(err));
                        }
                    }
                }
            })
            .expect("audio thread");
        Audio { tx }
    }

    pub fn play(&self, path: PathBuf, on_started: OnStarted) {
        let _ = self.tx.send((path, on_started));
    }
}
