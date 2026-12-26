// PC-side button actions: open a program or file, run a command, play a sound.
// Keybinds are not handled here: the XDeck types them itself over USB-HID.
//
// actions.json (in %APPDATA%\XDeck) maps button numbers to { type, value, ... }, e.g.
//   { "1": { "type": "app", "value": "C:\\Windows\\notepad.exe" }, "2": { "type": "keybind" } }
// The service owns the file; the app reads and writes it through the pipe (service-get/set-actions).
use crate::hub::Shared;
use serde_json::{Map, Value};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    App(String),
    Command(String),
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
            "command" => Some(Action::Command(value)),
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
            Action::Command(cmd) => command(cmd),
            Action::Sound(path) => {
                let shared2 = shared.clone();
                shared.audio.play(PathBuf::from(path), Box::new(move |err| report(&shared2, btn, &err)));
                Ok(())
            }
        };
        if let Err(err) = result {
            report(&shared, btn, &err);
        }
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
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let target = target.trim_matches('"');
    let path = Path::new(target);
    let is_url = target.contains("://");
    if !is_url && !path.exists() {
        return Err(format!("not found: {target}"));
    }
    // Programs often expect to start in their own folder.
    let dir = if is_url { None } else { path.parent().map(|p| wide(p.as_os_str())) };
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
    std::process::Command::new("cmd.exe")
        .raw_arg(format!("/D /S /C \"{cmd}\""))   // /S: cmd strips exactly the outer quotes, the rest stays as typed
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("{cmd}: {err}"))
}

type OnError = Box<dyn FnOnce(String) + Send>;

/// Sound output on its own thread (the audio stream must stay on one thread).
/// Sounds overlap; the output device is opened on first use and reopened after an error.
pub struct Audio {
    tx: Sender<(PathBuf, OnError)>,
}

impl Audio {
    pub fn start() -> Self {
        let (tx, rx) = channel::<(PathBuf, OnError)>();
        std::thread::Builder::new()
            .name("audio".into())
            .spawn(move || {
                let mut sink: Option<rodio::MixerDeviceSink> = None;
                for (path, on_error) in rx {
                    if sink.is_none() {
                        match rodio::DeviceSinkBuilder::open_default_sink() {
                            Ok(mut s) => {
                                s.log_on_drop(false);
                                sink = Some(s);
                            }
                            Err(err) => {
                                on_error(format!("no audio output: {err}"));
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
                        Ok(player) => player.detach(),
                        Err(err) => {
                            sink = None;   // maybe the output device went away: reopen next time
                            on_error(err);
                        }
                    }
                }
            })
            .expect("audio thread");
        Audio { tx }
    }

    pub fn play(&self, path: PathBuf, on_error: OnError) {
        let _ = self.tx.send((path, on_error));
    }
}
