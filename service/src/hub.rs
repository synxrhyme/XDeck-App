// Named pipe server and message routing between the app (pipe clients) and the XDeck.
//
// Every message is one JSON object per line, the same format the firmware speaks.
//   client -> service: "service-*" messages are handled here, everything else goes to the XDeck as is.
//   service -> client: every line from the XDeck, plus "service-*" messages (status, answers).
use crate::actions::{self, Actions, Audio, TestEvent};
use crate::device::DeviceHandle;
use crate::job::Job;
use crate::tray::UiHandle;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

pub const PIPE_NAME: &str = r"\\.\pipe\xdeck";
const CLIENT_LINE_MAX: usize = 1024 * 1024;

#[derive(Clone, Default, PartialEq)]
pub struct Status {
    /// COM port and firmware version of the connected XDeck.
    pub device: Option<(String, String)>,
    /// An XDeck-like port exists but another program holds it.
    pub busy: bool,
    pub released: bool,
}

impl Status {
    fn to_json(&self) -> Value {
        json!({
            "type": "service-status",
            "connected": self.device.is_some(),
            "busy": self.busy,
            "released": self.released,
            "port": self.device.as_ref().map(|d| &d.0),
            "version": self.device.as_ref().map(|d| &d.1),
        })
    }
}

#[derive(Default)]
struct Clients {
    senders: HashMap<u64, UnboundedSender<String>>,
    /// Client that asked for the port; when it disconnects the service takes the port back.
    release_owner: Option<u64>,
}

pub struct Shared {
    pub device: DeviceHandle,
    pub actions: Mutex<Actions>,
    pub audio: Audio,
    pub ui: UiHandle,
    pub lang: String,
    status: Mutex<Status>,
    clients: Mutex<Clients>,
    /// Test commands by client, with the client's `run` value.
    tests: Mutex<HashMap<u64, Vec<(Value, Arc<Job>)>>>,
    next_id: AtomicU64,
}

impl Shared {
    pub fn new(ui: UiHandle, audio: Audio, lang: String) -> Self {
        Shared {
            device: DeviceHandle::default(),
            actions: Mutex::new(Actions::load()),
            audio,
            ui,
            lang,
            status: Mutex::new(Status::default()),
            clients: Mutex::new(Clients::default()),
            tests: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// Called by the device thread when the connection changes.
    pub fn set_device_status(&self, device: Option<(String, String)>, busy: bool) {
        self.update_status(|s| {
            s.busy = busy && device.is_none();
            s.device = device;
        });
    }

    fn update_status(&self, change: impl FnOnce(&mut Status)) {
        let status = {
            let mut status = self.status.lock().unwrap();
            let before = status.clone();
            change(&mut status);
            status.released = self.device.is_released();
            if *status == before {
                return;
            }
            status.clone()
        };
        self.broadcast(&status.to_json().to_string());
        self.ui.status_changed(status);
    }

    /// One line from the XDeck: runs the button's PC action on a press, and goes to every client.
    pub fn on_device_line(self: &Arc<Self>, line: &str) {
        if let Ok(msg) = serde_json::from_str::<Value>(line) {
            if msg["type"] == "event" && msg["event"] == "press" {
                if let Some(btn) = msg["btn"].as_u64() {
                    let action = self.actions.lock().unwrap().get(btn);
                    if let Some(action) = action {
                        actions::run(self.clone(), btn, action);
                    }
                }
            }
        }
        self.broadcast(line);
    }

    fn broadcast(&self, line: &str) {
        let clients = self.clients.lock().unwrap();
        for sender in clients.senders.values() {
            let _ = sender.send(line.to_owned());
        }
    }

    fn send_to(&self, id: u64, msg: Value) {
        if let Some(sender) = self.clients.lock().unwrap().senders.get(&id) {
            let _ = sender.send(msg.to_string());
        }
    }

    pub fn release_port(&self, owner: Option<u64>) {
        self.clients.lock().unwrap().release_owner = owner;
        self.device.release();
        crate::log::info("port released");
        self.update_status(|s| {
            s.device = None;
            s.busy = false;
        });
    }

    pub fn resume_port(&self) {
        self.clients.lock().unwrap().release_owner = None;
        if self.device.is_released() {
            crate::log::info("port resumed");
        }
        self.device.resume();
        self.update_status(|_| {});
    }

    /// The client is done with its tests: nothing of them may keep running in the background.
    fn end_tests(&self, id: u64) {
        let jobs = self.tests.lock().unwrap().remove(&id).unwrap_or_default();
        for (_, job) in jobs {
            job.stop_background();
        }
    }

    /// The service quits.
    pub fn stop_all_tests(&self) {
        let ids: Vec<u64> = self.tests.lock().unwrap().keys().copied().collect();
        for id in ids {
            self.end_tests(id);
        }
    }

    /// Handles one line from pipe client `id`.
    fn on_client_line(self: &Arc<Self>, id: u64, line: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(line) else {
            self.send_to(id, json!({ "type": "service-error", "message": "invalid json" }));
            return;
        };
        let kind = msg["type"].as_str().unwrap_or("");
        if !kind.starts_with("service-") {
            if !self.device.send_line(line) {
                self.send_to(id, json!({ "type": "service-error", "cmd": kind, "message": "not connected" }));
            }
            return;
        }

        match kind {
            "service-hello" => {
                if let Some(path) = msg["app_path"].as_str() {
                    let args = msg["app_args"].as_str().unwrap_or("").to_owned();
                    self.ui.app_path(path.to_owned(), args);
                }
                let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
                self.send_to(id, json!({ "type": "service-hello", "version": env!("CARGO_PKG_VERSION"), "exe": exe }));
                self.send_to(id, self.status().to_json());
            }
            "service-get-status" => self.send_to(id, self.status().to_json()),
            "service-release-port" => self.release_port(Some(id)),
            "service-resume-port" => self.resume_port(),
            "service-get-actions" => {
                let all = self.actions.lock().unwrap().all();
                self.send_to(id, json!({ "type": "service-actions", "actions": all }));
            }
            "service-set-actions" => {
                let ok = self.actions.lock().unwrap().set(msg["actions"].clone());
                self.send_to(id, json!({ "type": "service-ack", "cmd": kind, "ok": ok }));
            }
            // Runs an action once (test button in the editor); output and outcome go to this client only.
            "service-run-action" => match actions::Action::from_json(&msg["action"]) {
                Some(action) => {
                    self.end_tests(id);   // one test at a time
                    self.send_to(id, json!({ "type": "service-ack", "cmd": kind, "ok": true }));
                    let (shared, run) = (self.clone(), msg["run"].clone());
                    let job = match Job::new() {
                        Ok(job) => Arc::new(job),
                        Err(err) => {
                            self.send_to(id, json!({ "type": "service-action-result", "run": run, "ok": false, "error": err }));
                            return;
                        }
                    };
                    self.tests.lock().unwrap().entry(id).or_default().push((run.clone(), job.clone()));
                    actions::test(self.clone(), action, job.clone(), move |event| {
                        shared.send_to(id, match event {
                            TestEvent::Output(text) => json!({ "type": "service-action-output", "run": run, "text": text }),
                            TestEvent::Done(_) if job.stopped() => {
                                json!({ "type": "service-action-result", "run": run, "ok": false, "stopped": true })
                            }
                            TestEvent::Done(Ok(code)) => {
                                json!({ "type": "service-action-result", "run": run, "ok": code.unwrap_or(0) == 0, "code": code })
                            }
                            TestEvent::Done(Err(err)) => {
                                json!({ "type": "service-action-result", "run": run, "ok": false, "error": err })
                            }
                        });
                    });
                }
                None => self.send_to(id, json!({ "type": "service-ack", "cmd": kind, "ok": false })),
            },
            // With `run`: stops this test command and everything it started. Without: the client is done testing.
            "service-stop-action" => match msg.get("run") {
                Some(run) => {
                    let tests = self.tests.lock().unwrap();
                    for (_, job) in tests.get(&id).into_iter().flatten().filter(|(r, _)| r == run) {
                        job.stop();
                    }
                }
                None => self.end_tests(id),
            },
            // USB serial ports (the firmware updater looks for the ROM download port; esptool opens it itself).
            "service-list-ports" => {
                self.send_to(id, json!({ "type": "service-ports", "ports": crate::device::list_ports() }));
            }
            "service-quit" => self.ui.quit(),
            _ => self.send_to(id, json!({ "type": "service-error", "cmd": kind, "message": "unknown command" })),
        }
    }

    fn add_client(&self, sender: UnboundedSender<String>) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.clients.lock().unwrap().senders.insert(id, sender);
        id
    }

    fn remove_client(&self, id: u64) {
        let was_owner = {
            let mut clients = self.clients.lock().unwrap();
            clients.senders.remove(&id);
            clients.release_owner == Some(id)
        };
        self.end_tests(id);
        // An app that crashed mid-update must not leave the buttons dead.
        if was_owner {
            self.resume_port();
        }
    }
}

/// Creates the first pipe instance; fails if another service already owns the name.
pub fn create_first_pipe() -> std::io::Result<NamedPipeServer> {
    ServerOptions::new().first_pipe_instance(true).create(PIPE_NAME)
}

pub async fn serve(shared: Arc<Shared>, mut server: NamedPipeServer) {
    loop {
        if let Err(err) = server.connect().await {
            crate::log::info(&format!("pipe connect failed: {err}"));
        } else {
            tokio::spawn(handle_client(shared.clone(), server));
        }
        server = loop {
            match ServerOptions::new().create(PIPE_NAME) {
                Ok(next) => break next,
                Err(err) => {
                    crate::log::info(&format!("pipe create failed: {err}"));
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        };
    }
}

async fn handle_client(shared: Arc<Shared>, pipe: NamedPipeServer) {
    let (reader, mut writer) = tokio::io::split(pipe);
    let (tx, mut rx) = unbounded_channel::<String>();
    let id = shared.add_client(tx);

    let write_task = tokio::spawn(async move {
        while let Some(mut line) = rx.recv().await {
            line.push('\n');
            if writer.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
    });

    let mut reader = BufReader::new(reader);
    let mut line = String::new();
    loop {
        line.clear();
        match (&mut reader).take(CLIENT_LINE_MAX as u64).read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    shared.on_client_line(id, trimmed);
                }
            }
        }
    }

    shared.remove_client(id);
    write_task.abort();
}

