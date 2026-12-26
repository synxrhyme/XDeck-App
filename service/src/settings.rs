// Paths, the service's own settings (service.json) and the Windows autostart entry.
use serde_json::{json, Value};
use std::path::PathBuf;
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "XDeck Service";

/// %APPDATA%\XDeck, the same folder the Electron app uses (app.getPath("userData")).
pub fn data_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    base.join("XDeck")
}

pub fn actions_path() -> PathBuf {
    data_dir().join("actions.json")
}

fn settings_path() -> PathBuf {
    data_dir().join("service.json")
}

#[derive(Clone)]
pub struct Settings {
    pub autostart: bool,
    /// Executable of the Electron app, reported by the app itself ("service-hello"); used by "Open XDeck".
    pub app_path: Option<String>,
    /// Command line for app_path ("" when packaged; the app folder in dev, where app_path is electron.exe).
    pub app_args: String,
    /// "de" or "en", taken from the app's config.json.
    pub lang: String,
}

impl Settings {
    pub fn load() -> Self {
        let saved: Value = std::fs::read_to_string(settings_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null);
        let app_config: Value = std::fs::read_to_string(data_dir().join("config.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null);

        let settings = Settings {
            autostart: saved["autostart"].as_bool().unwrap_or(true),   // on by default: actions should work after a reboot
            app_path: saved["app_path"].as_str().map(str::to_owned),
            app_args: saved["app_args"].as_str().unwrap_or("").to_owned(),
            lang: app_config["lang_name"].as_str().unwrap_or("de").to_owned(),
        };
        if saved.is_null() {
            settings.save();
        }
        settings
    }

    pub fn save(&self) {
        let value = json!({ "autostart": self.autostart, "app_path": self.app_path, "app_args": self.app_args });
        let _ = std::fs::create_dir_all(data_dir());
        if let Err(err) = std::fs::write(settings_path(), serde_json::to_string_pretty(&value).unwrap()) {
            crate::log::info(&format!("saving service.json failed: {err}"));
        }
    }

    /// Writes or removes the HKCU Run entry. Rewritten on every start, because each app update
    /// installs the service into a new app-<version> folder.
    pub fn apply_autostart(&self) {
        let result = (|| -> std::io::Result<()> {
            let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN_KEY)?;
            if self.autostart {
                let exe = std::env::current_exe()?;
                key.set_value(RUN_VALUE, &format!("\"{}\" --autostart", exe.display()))?;
            } else {
                match key.delete_value(RUN_VALUE) {
                    Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
                    _ => {}
                }
            }
            Ok(())
        })();
        if let Err(err) = result {
            crate::log::info(&format!("autostart entry failed: {err}"));
        }
    }
}
