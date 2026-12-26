// Serial side: finds the XDeck, keeps its COM port open and turns its output into JSON lines.
// Runs on its own thread because the serialport crate is blocking.
//
// Windows reports no stable serial number for the composite TinyUSB device, so every Espressif port
// (VID 303A) is asked for its version; the first one that answers like an XDeck is kept open.
use crate::hub::Shared;
use serialport::{SerialPort, SerialPortType};
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const ESPRESSIF_VID: u16 = 0x303a;
const BAUD: u32 = 115_200;
const POLL: Duration = Duration::from_millis(1000);
const PROBE_TIMEOUT: Duration = Duration::from_millis(1000);
const READ_TIMEOUT: Duration = Duration::from_millis(50);
const LINE_MAX: usize = 16 * 1024;

#[derive(Default)]
pub struct DeviceHandle {
    writer: Mutex<Option<Box<dyn SerialPort>>>,
    released: AtomicBool,
}

impl DeviceHandle {
    /// Sends one JSON line to the XDeck. False if no XDeck is connected.
    pub fn send_line(&self, line: &str) -> bool {
        let mut writer = self.writer.lock().unwrap();
        let Some(port) = writer.as_mut() else { return false };
        let mut data = Vec::with_capacity(line.len() + 1);
        data.extend_from_slice(line.as_bytes());
        data.push(b'\n');
        match port.write_all(&data).and_then(|_| port.flush()) {
            Ok(()) => true,
            Err(err) => {
                crate::log::info(&format!("write to XDeck failed: {err}"));
                false
            }
        }
    }

    /// Closes the port and stops looking for the XDeck (e.g. so the app's firmware updater can open it).
    pub fn release(&self) {
        self.released.store(true, Ordering::SeqCst);
        self.writer.lock().unwrap().take();
    }

    pub fn resume(&self) {
        self.released.store(false, Ordering::SeqCst);
    }

    pub fn is_released(&self) -> bool {
        self.released.load(Ordering::SeqCst)
    }
}

pub fn start(shared: Arc<Shared>) {
    std::thread::Builder::new()
        .name("device".into())
        .spawn(move || run(shared))
        .expect("device thread");
}

fn run(shared: Arc<Shared>) {
    let mut last_path: Option<String> = None;
    loop {
        if shared.device.is_released() {
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }

        match find(last_path.as_deref()) {
            Found::Port { path, port, version } => {
                crate::log::info(&format!("XDeck {version} on {path}"));
                last_path = Some(path.clone());
                read_loop(&shared, path, port, version);
                crate::log::info("XDeck disconnected");
                shared.set_device_status(None, false);
            }
            Found::Busy => shared.set_device_status(None, true),
            Found::None => shared.set_device_status(None, false),
        }
        std::thread::sleep(POLL);
    }
}

enum Found {
    Port { path: String, port: Box<dyn SerialPort>, version: String },
    Busy,
    None,
}

fn find(preferred: Option<&str>) -> Found {
    let mut paths: Vec<String> = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| matches!(&p.port_type, SerialPortType::UsbPort(usb) if usb.vid == ESPRESSIF_VID))
        .map(|p| p.port_name)
        .collect();
    paths.sort_by_key(|p| Some(p.as_str()) != preferred);   // last known port first

    let mut busy = false;
    for path in paths {
        match probe(&path) {
            Ok(Some((port, version))) => return Found::Port { path, port, version },
            Ok(None) => {}
            Err(err) => {
                // "Access denied": another program holds the port (old app version, Arduino IDE, ...).
                if matches!(err.kind, serialport::ErrorKind::Io(ErrorKind::PermissionDenied))
                    || err.description.to_lowercase().contains("access")
                {
                    busy = true;
                }
            }
        }
    }
    if busy { Found::Busy } else { Found::None }
}

/// All USB serial ports as [{ "path", "vid", "pid" }] (ids as lowercase hex, like node-serialport).
pub fn list_ports() -> Vec<serde_json::Value> {
    serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| match p.port_type {
            SerialPortType::UsbPort(usb) => Some(serde_json::json!({
                "path": p.port_name,
                "vid": format!("{:04x}", usb.vid),
                "pid": format!("{:04x}", usb.pid),
            })),
            _ => None,
        })
        .collect()
}

/// Opens the port and asks for the version. Returns the open port if it answers like an XDeck.
fn probe(path: &str) -> serialport::Result<Option<(Box<dyn SerialPort>, String)>> {
    let mut port = serialport::new(path, BAUD).timeout(READ_TIMEOUT).open()?;
    let _ = port.write_data_terminal_ready(true);   // TinyUSB CDC only talks to a host that set DTR
    let _ = port.clear(serialport::ClearBuffer::Input);
    port.write_all(b"{\"type\":\"get-version\"}\n")?;

    let deadline = Instant::now() + PROBE_TIMEOUT;
    let mut lines = LineBuffer::default();
    let mut buf = [0u8; 512];
    while Instant::now() < deadline {
        match port.read(&mut buf) {
            Ok(n) => {
                for line in lines.push(&buf[..n]) {
                    if let Some(version) = version_of(&line) {
                        return Ok(Some((port, version)));
                    }
                }
            }
            Err(err) if err.kind() == ErrorKind::TimedOut => {}
            Err(_) => return Ok(None),
        }
    }
    Ok(None)
}

/// Version string if the line is the firmware's answer to get-version (new and old firmware).
pub fn version_of(line: &str) -> Option<String> {
    let msg: serde_json::Value = serde_json::from_str(line).ok()?;
    let is_version = msg["type"] == "version" || msg["header"] == "version_update";
    if is_version { msg["version"].as_str().map(str::to_owned) } else { None }
}

fn read_loop(shared: &Arc<Shared>, path: String, mut port: Box<dyn SerialPort>, version: String) {
    if shared.device.is_released() {
        return;   // released while probing: close right away
    }
    match port.try_clone() {
        Ok(writer) => *shared.device.writer.lock().unwrap() = Some(writer),
        Err(err) => {
            crate::log::info(&format!("cannot clone port {path}: {err}"));
            return;
        }
    }
    shared.set_device_status(Some((path, version)), false);

    let mut lines = LineBuffer::default();
    let mut buf = [0u8; 1024];
    loop {
        if shared.device.is_released() {
            break;
        }
        match port.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for line in lines.push(&buf[..n]) {
                    shared.on_device_line(&line);
                }
            }
            Err(err) if err.kind() == ErrorKind::TimedOut => {}
            Err(err) => {
                crate::log::info(&format!("read from XDeck failed: {err}"));
                break;
            }
        }
    }
    shared.device.writer.lock().unwrap().take();
}

/// Splits a byte stream into trimmed, non-empty UTF-8 lines.
#[derive(Default)]
struct LineBuffer {
    data: Vec<u8>,
}

impl LineBuffer {
    fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                let line = String::from_utf8_lossy(&self.data).trim().to_owned();
                if !line.is_empty() {
                    out.push(line);
                }
                self.data.clear();
            } else if self.data.len() < LINE_MAX {
                self.data.push(b);
            }
        }
        out
    }
}
