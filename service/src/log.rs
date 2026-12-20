// Tiny append-only log in %APPDATA%\XDeck\service.log (the service has no console in release builds).
use std::fs::OpenOptions;
use std::io::Write;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 512 * 1024;

static FILE: Mutex<Option<std::fs::File>> = Mutex::new(None);

pub fn init() {
    let path = crate::settings::data_dir().join("service.log");
    let _ = std::fs::create_dir_all(crate::settings::data_dir());
    let too_big = std::fs::metadata(&path).map(|m| m.len() > MAX_BYTES).unwrap_or(false);
    let file = OpenOptions::new().create(true).append(!too_big).write(true).truncate(too_big).open(&path).ok();
    *FILE.lock().unwrap() = file;
}

pub fn info(msg: &str) {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let line = format!("[{secs}] {msg}\n");
    #[cfg(debug_assertions)]
    eprint!("{line}");
    if let Some(file) = FILE.lock().unwrap().as_mut() {
        let _ = file.write_all(line.as_bytes());
    }
}
