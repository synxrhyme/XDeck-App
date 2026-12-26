// Tray icon and the Win32 message loop on the main thread.
// Other threads talk to it through UiHandle: a channel plus a WM_APP thread message that wakes the loop.
use crate::hub::{Shared, Status};
use crate::settings::Settings;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Arc;
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, MessageBoxW, PeekMessageW, PostThreadMessageW, TranslateMessage, IDYES, MB_DEFBUTTON2,
    MB_ICONWARNING, MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO, MSG, PM_NOREMOVE, WM_APP,
};

enum UiEvent {
    Status(Status),
    AppPath(String, String),
    Quit,
    OpenApp,
    Menu(tray_icon::menu::MenuId),
}

#[derive(Clone)]
pub struct UiHandle {
    thread_id: u32,
    tx: Sender<UiEvent>,
    rx: Arc<std::sync::Mutex<Option<Receiver<UiEvent>>>>,
}

impl UiHandle {
    /// Must be called on the thread that later calls `run`.
    pub fn for_current_thread() -> Self {
        unsafe {
            let mut msg: MSG = std::mem::zeroed();
            PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);   // creates the thread's message queue
        }
        let (tx, rx) = channel();
        UiHandle { thread_id: unsafe { GetCurrentThreadId() }, tx, rx: Arc::new(std::sync::Mutex::new(Some(rx))) }
    }

    fn send(&self, event: UiEvent) {
        let _ = self.tx.send(event);
        unsafe { PostThreadMessageW(self.thread_id, WM_APP, 0, 0) };
    }

    pub fn status_changed(&self, status: Status) {
        self.send(UiEvent::Status(status));
    }

    pub fn app_path(&self, path: String, args: String) {
        self.send(UiEvent::AppPath(path, args));
    }

    pub fn quit(&self) {
        self.send(UiEvent::Quit);
    }
}

struct Texts {
    connected: &'static str,
    not_connected: &'static str,
    busy: &'static str,
    released: &'static str,
    open: &'static str,
    autostart: &'static str,
    quit: &'static str,
    quit_title: &'static str,
    quit_warning: &'static str,
}

fn texts(lang: &str) -> Texts {
    if lang == "en" {
        Texts {
            connected: "XDeck connected",
            not_connected: "XDeck not connected",
            busy: "XDeck is used by another program",
            released: "XDeck released for firmware update",
            open: "Open XDeck app",
            autostart: "Start with Windows",
            quit: "Quit XDeck service",
            quit_title: "Quit XDeck service?",
            quit_warning: "Without the XDeck service some XDeck functions stop working: keys no longer open apps, run commands or play sounds, and the XDeck app cannot reach the XDeck.\n\nKeybinds keep working, the XDeck types them itself.\n\nThe service starts again with the XDeck app or at the next Windows login (if autostart is on).\n\nQuit anyway?",
        }
    } else {
        Texts {
            connected: "XDeck verbunden",
            not_connected: "XDeck nicht verbunden",
            busy: "XDeck wird von einem anderen Programm benutzt",
            released: "XDeck für Firmware-Update freigegeben",
            open: "XDeck-App öffnen",
            autostart: "Mit Windows starten",
            quit: "XDeck-Dienst beenden",
            quit_title: "XDeck-Dienst beenden?",
            quit_warning: "Ohne den XDeck-Dienst funktionieren manche Funktionen des XDeck nicht mehr: Tasten öffnen keine Apps mehr, führen keine Befehle aus und spielen keine Sounds ab, und die XDeck-App erreicht das XDeck nicht.\n\nKeybinds funktionieren weiter, die tippt das XDeck selbst.\n\nDer Dienst startet wieder mit der XDeck-App oder bei der nächsten Windows-Anmeldung (wenn Autostart an ist).\n\nTrotzdem beenden?",
        }
    }
}

fn status_text(t: &Texts, s: &Status) -> String {
    match (&s.device, s.released, s.busy) {
        (Some((port, version)), _, _) => format!("{} ({port}, v{version})", t.connected),
        (None, true, _) => t.released.to_owned(),
        (None, false, true) => t.busy.to_owned(),
        _ => t.not_connected.to_owned(),
    }
}

fn load_icon() -> Icon {
    let img = image::load_from_memory(include_bytes!("../../icon.png")).expect("icon.png").into_rgba8();
    let img = image::imageops::resize(&img, 64, 64, image::imageops::FilterType::Triangle);
    let (w, h) = img.dimensions();
    Icon::from_rgba(img.into_raw(), w, h).expect("tray icon")
}

/// Runs the tray until "Quit" (from the menu or a "service-quit" message).
pub fn run(shared: Arc<Shared>, mut settings: Settings) {
    let ui = shared.ui.clone();
    let rx = ui.rx.lock().unwrap().take().expect("tray::run called twice");
    let t = texts(&shared.lang);

    let status_item = MenuItem::new(status_text(&t, &shared.status()), false, None);
    let open_item = MenuItem::new(t.open, true, None);
    let autostart_item = CheckMenuItem::new(t.autostart, true, settings.autostart, None);
    let quit_item = MenuItem::new(t.quit, true, None);
    let menu = Menu::new();
    let _ = menu.append_items(&[
        &status_item,
        &PredefinedMenuItem::separator(),
        &open_item,
        &autostart_item,
        &PredefinedMenuItem::separator(),
        &quit_item,
    ]);

    let tray = TrayIconBuilder::new()
        .with_icon(load_icon())
        .with_tooltip(status_text(&t, &shared.status()))
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .expect("tray icon");

    {
        let ui = ui.clone();
        MenuEvent::set_event_handler(Some(Arc::new(move |e: MenuEvent| ui.send(UiEvent::Menu(e.id)))));
    }
    {
        let ui = ui.clone();
        TrayIconEvent::set_event_handler(Some(move |e: TrayIconEvent| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                ui.send(UiEvent::OpenApp);
            }
        }));
    }

    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        'outer: loop {
            if GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) <= 0 {
                break;
            }
            if !(msg.hwnd.is_null() && msg.message == WM_APP) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            while let Ok(event) = rx.try_recv() {
                match event {
                    UiEvent::Status(status) => {
                        let text = status_text(&t, &status);
                        status_item.set_text(&text);
                        let _ = tray.set_tooltip(Some(&text));
                    }
                    UiEvent::AppPath(path, args) => {
                        if settings.app_path.as_deref() != Some(&path) || settings.app_args != args {
                            settings.app_path = Some(path);
                            settings.app_args = args;
                            settings.save();
                        }
                    }
                    UiEvent::OpenApp => open_app(&settings),
                    UiEvent::Quit => break 'outer,
                    UiEvent::Menu(id) if id == *open_item.id() => open_app(&settings),
                    UiEvent::Menu(id) if id == *autostart_item.id() => {
                        settings.autostart = autostart_item.is_checked();
                        settings.save();
                        settings.apply_autostart();
                    }
                    UiEvent::Menu(id) if id == *quit_item.id() => {
                        if confirm_quit(&t) {
                            break 'outer;
                        }
                    }
                    UiEvent::Menu(_) => {}
                }
            }
        }
    }
    drop(tray);
}

/// Warns that PC actions stop without the service. True if the user still wants to quit.
fn confirm_quit(t: &Texts) -> bool {
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (text, title) = (wide(t.quit_warning), wide(t.quit_title));
    let answer = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_TOPMOST | MB_SETFOREGROUND,
        )
    };
    answer == IDYES
}

/// Starts the Electron app (single instance: an open app just comes to the front).
fn open_app(settings: &Settings) {
    let args = if settings.app_path.is_some() { settings.app_args.clone() } else { String::new() };
    let path = settings.app_path.clone().or_else(|| {
        // packaged: <app>\resources\xdeck-service.exe next to <app>\XDeck.exe
        let exe = std::env::current_exe().ok()?;
        let guess = exe.parent()?.parent()?.join("XDeck.exe");
        guess.exists().then(|| guess.display().to_string())
    });
    match path {
        Some(path) => {
            if let Err(err) = crate::actions::open_with(&path, &args) {
                crate::log::info(&format!("open app failed: {err}"));
            }
        }
        None => crate::log::info("open app: app path unknown"),
    }
}
