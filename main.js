const { ipcMain, Menu, Tray, Notification, dialog } = require('electron');
const { app, BrowserWindow }                        = require('electron/main');
const { updateElectronApp }                         = require("update-electron-app");
const fs                                            = require("fs");
const path                                          = require("path");
const { createDevice }                              = require("./device");

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) { app.quit(); }
// Uninstall: stop the XDeck service and remove its autostart entry, else its files stay locked and it comes back on login.
if (process.argv[1] == "--squirrel-uninstall") {
    const { execSync } = require("child_process");
    for (const cmd of ['taskkill /IM xdeck-service.exe /F', 'reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "XDeck Service" /f']) {
        try { execSync(cmd, { stdio: "ignore", windowsHide: true }); } catch { /* not running / no entry */ }
    }
}
if (require('electron-squirrel-startup')) { app.quit(); }

updateElectronApp();

const icon_path = path.join(__dirname, 'icon.ico');
const assets_path = path.join(__dirname, "resources", "assets");

// User settings live outside the read-only app package (app.asar) and survive updates; windows find them via XDECK_DATA.
const data_path = app.getPath("userData");
process.env.XDECK_DATA = data_path;
const main_config_path = path.join(data_path, "config.json");
if (!fs.existsSync(main_config_path)) {
    fs.mkdirSync(data_path, { recursive: true });
    fs.copyFileSync(path.join(assets_path, "default-config.json"), main_config_path);
}
const main_config = JSON.parse(fs.readFileSync(main_config_path, "utf-8"));

const lang_path = path.join(assets_path, "lang", main_config.lang_name + ".lang");
const lang = fs.readFileSync(lang_path, "utf-8").split(/\r?\n/);

let always_on_top = main_config.always_on_top;
let ui_scale = main_config.ui_scale ?? 1.25;   // default 125% until the user picks something in settings

let dialogWindow = null;
let errorBox = null;

let name_incomplete = false;
let unsaved_changes = false;
let currently_connected = false;

let firmware_version;

let xdeck_updating = false;   // firmware update running -> windows must not close
let update_status = null;     // last status for the update popup

function createWindow() {
    const win = new BrowserWindow({
        show: false,
        minWidth: 800,
        minHeight: 950,
        width: 1600,
        height: 1000,
        icon: icon_path,
        // own title bar: pages draw it (.topbar), Windows only the caption buttons; same height maximized and windowed
        titleBarStyle: "hidden",
        titleBarOverlay: { color: "#0c0c0e", symbolColor: "#9a9aa4", height: Math.round(52 * ui_scale) },
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
        }
    });

    if (!app.isPackaged) { win.webContents.toggleDevTools(); }

    // zoom set here, not via webPreferences.zoomFactor: that one resets every page change to the start value
    win.webContents.on("did-navigate", () => win.webContents.setZoomFactor(ui_scale));

    if (singleInstance) {
        app.on("second-instance", (event, commandLine, workingDirectory, additionalData) => {
            win.show();
            if (win.isMinimized()) { win.restore(); }
            win.focus();
        })
    }

    function createCustomDialog(type) {
        let _width;
        let _height;

        if (type == "updating-xdeck") {
            _width = 650;
            _height = 260;
        }
        else {
            _width = 450;
            _height = 165;
        }

        dialogWindow = new BrowserWindow({
            width: _width,
            height: _height,
            resizable: false,
            frame: false,
            modal: true,
            parent: win,
            show: false,
            icon: icon_path,
            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
            }
        });

        if (type == "updating-xdeck") {
            dialogWindow.loadFile(path.join(assets_path, "updating-xdeck", "index.html"));

            dialogWindow.on("close", (event) => {
                if (xdeck_updating) {
                    event.preventDefault();
                }
            });

            dialogWindow.webContents.on("did-finish-load", sendUpdateStatus);
        }
        else {
            dialogWindow.loadFile(path.join(assets_path, "dialog-window", "index.html"));
            
            if (type == "close") {
                setTimeout(() => {
                    dialogWindow.webContents.send("toDialog_close-type");
                }, 100);
            }
            else if (type == "redirect") {
                setTimeout(() => {
                    dialogWindow.webContents.send("toDialog_redirect-type");
                }, 100);
            }
            else if (type == "redirect_nameIncomplete") {
                setTimeout(() => {
                    dialogWindow.webContents.send("toDialog_redirect-type-nameIncomplete");
                }, 100);
            }

            dialogWindow.on("close", (event) => {
                event.preventDefault();
                dialogWindow.destroy();
            });
        }

        dialogWindow.once('ready-to-show', () => { dialogWindow.show(); });
    }

    function sendUpdateStatus() {
        if (update_status && dialogWindow && !dialogWindow.isDestroyed()) {
            dialogWindow.webContents.send("toDialog_update-status", update_status);
        }
    }

    function createErrorBox(type) {
        let errorbox_height;
        
        if (type == "name-incomplete") {
            errorbox_height = 160;
        }
        else {
            errorbox_height = 200;
        }

        errorBox = new BrowserWindow({
            width: 450,
            height: errorbox_height,
            resizable: false,
            frame: false,
            modal: true,
            parent: win,
            show: false,
            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false
            }
        });

        errorBox.loadFile(path.join(assets_path, type, "index.html"));

        errorBox.once('ready-to-show', () => { errorBox.show() });
        errorBox.on("close", (event) => {
            event.preventDefault();
            errorBox.destroy();
        });
    }

    ipcMain.on("toMain_dialog-apply-redirect", () => {
        win.webContents.send("toRenderer_dialog-apply");
    })
    ipcMain.on("toMain_dialog-apply-close", () => {
        win.webContents.send("toRenderer_dialog-apply");
    })

    ipcMain.on("toMain_dialog-exit-redirect", () => {
        win.webContents.send("toRenderer_disconnect");
        win.loadFile(path.join(__dirname, "app", "index.html"), { hash: "config-site" });
        dialogWindow.destroy();
    })
    ipcMain.on("toMain_dialog-exit-close",  () => {
        dialogWindow.destroy();
        app.exit(0);
    })

    ipcMain.on("toMain_dialog-close", () => {
        if (dialogWindow && !dialogWindow.isDestroyed()) { dialogWindow.destroy(); }
    });

    ipcMain.on("toMain_errorbox-close",    () => { errorBox.destroy(); })
    ipcMain.on("toMain_errorbox-redirect", () => {
        win.loadFile(path.join(__dirname, "app", "index.html"), { hash: "config-site" });
        errorBox.destroy();
    })

    ipcMain.on("toMain_errorbox-cfgsite-close",    () => { errorBox.destroy(); })
    ipcMain.on("toMain_errorbox-cfgsite-redirect", () => {
        errorBox.destroy();
        app.exit(0);
    })

    ipcMain.on("toMain_connected",                       () => { currently_connected = true;                     });
    ipcMain.on("toMain_disconnected",                    () => { currently_connected = false;                    });
    ipcMain.on("toMain_unsavedValues",                   () => { unsaved_changes = true;                         });
    ipcMain.on("toMain_savedValues",                     () => { unsaved_changes = false;                        });
    ipcMain.on("toMain_nameIncompleteVal",               () => { name_incomplete = true;                         });
    ipcMain.on("toMain_nameCompleteVal",                 () => { name_incomplete = false;                        });
    ipcMain.on("toMain_alwaysOnTop",                     () => { win.setAlwaysOnTop(true);                       });
    ipcMain.on("toMain_notAlwaysOnTop",                  () => { win.setAlwaysOnTop(false);                      });
    ipcMain.on("toMain_uiScale", (event, scale) => {
        ui_scale = scale;
        win.webContents.setZoomFactor(scale);
        win.setTitleBarOverlay({ height: Math.round(52 * scale) });   // caption buttons stay as tall as the scaled .topbar
    });
    ipcMain.on("toMain_askForExit",                      () => { createCustomDialog("redirect");                 });
    ipcMain.on("toMain_askForExit_nameIncomplete",       () => { createCustomDialog("redirect-nameIncomplete");  });
    ipcMain.on("toMain_dialog-updating-xdeck",           () => { xdeck_updating = true; update_status = null; createCustomDialog("updating-xdeck"); });
    ipcMain.on("toMain_update-status",                   (event, args) => { update_status = args; sendUpdateStatus(); });
    ipcMain.on("toMain_update-finished",                 () => { xdeck_updating = false;                         });
    ipcMain.on("toMain_nameIncomplete",                  () => { createErrorBox("name-incomplete");              });
    ipcMain.on("toMain_xdeckNotConnected",         () => { createErrorBox("xdeck-not-connected");          });
    ipcMain.on("toMain_xdeckNotConnected_cfgSite", () => { createErrorBox("xdeck-not-connected-config");   });

    // Device layer: talks to the XDeck service (service/), which holds the COM port and runs the button actions.
    const device = createDevice(app, (kind, data) => {
        if (!win.isDestroyed()) { win.webContents.send("toRenderer_device-" + kind, data); }
    });
    ipcMain.on("toMain_device-start", () => { device.start(); });
    ipcMain.on("toMain_device-stop",  () => { device.stop(); });    // updater view opens the port itself
    ipcMain.on("toMain_device-send",  (event, msg) => { device.send(msg); });

    // Button actions live only on the PC (never on the device), see vault "Aktionen-System".
    // The service owns actions.json; without a running service the file is used directly.
    const actions_path = path.join(data_path, "actions.json");
    ipcMain.handle("toMain_actions-get", async () => {
        try { return await device.getActions(); } catch (err) { console.warn("actions via service:", err.message); }
        try { return JSON.parse(fs.readFileSync(actions_path, "utf-8")); } catch { return {}; }
    });
    ipcMain.handle("toMain_actions-set", async (event, actions) => {
        try { return await device.setActions(actions); } catch (err) { console.warn("actions via service:", err.message); }
        fs.writeFileSync(actions_path, JSON.stringify(actions, null, 2));
    });
    ipcMain.handle("toMain_service-state", () => device.serviceState());
    ipcMain.on("toMain_service-start", () => { device.startService(); });
    ipcMain.handle("toMain_list-ports", async () => {
        try { return await device.listPorts(); } catch { return []; }
    });
    ipcMain.handle("toMain_actions-run", async (event, btn, action) => {
        try { return await device.runAction(btn, action); } catch { return false; }
    });
    ipcMain.handle("toMain_pick-file", async (event, kind) => {
        const filters = kind == "sound"
            ? [{ name: "Audio", extensions: ["mp3", "wav", "ogg", "flac", "m4a"] }]
            : [{ name: "Programme", extensions: ["exe", "lnk", "bat", "cmd"] }, { name: "*", extensions: ["*"] }];
        const result = await dialog.showOpenDialog(win, { properties: ["openFile"], filters });
        return result.canceled ? null : result.filePaths[0];
    });

    ipcMain.on("toMain_dialog-get-last-xdeck-version",   ()            => { win.webContents.send("toRenderer_xdeck-firmware-version", { data: firmware_version }); });
    ipcMain.on("toMain_dialog-set-last-xdeck-version",   (event, args) => { firmware_version = args.data; });


    win.on('close', (event) => {
        if (xdeck_updating) {
            event.preventDefault();
            if (dialogWindow && !dialogWindow.isDestroyed()) { dialogWindow.show(); dialogWindow.focus(); }
            return;
        }

        if (currently_connected) {
            event.preventDefault();

            win.webContents.send("toRenderer_disconnect");

            if (name_incomplete) {
                createErrorBox("name-incomplete");
            }
            else if (unsaved_changes) {
                createCustomDialog("close");
            }
            else {
                setTimeout(() => {
                    app.exit(0);
                }, 100);
            }
        }
    });

    win.removeMenu();
    win.loadFile(path.join(__dirname, "main-menu", "index.html"));

    win.setAlwaysOnTop(always_on_top, "screen");

    win.once('ready-to-show', () => { win.show(); })

    function to_tray() {
        win.hide();

        if (errorBox) {
            if (!errorBox.isDestroyed()) {
                errorBox.hide();
            }
        }
        if (dialogWindow) {
            if (!dialogWindow.isDestroyed()) {
                dialogWindow.hide();
            }
        }
    }

    function from_tray() {
        win.show();

        if (errorBox) {
            if (!errorBox.isDestroyed()) {
                errorBox.show();
            }
        }
        if (dialogWindow) {
            if (!dialogWindow.isDestroyed()) {
                dialogWindow.show();
            }
        }
    }

    const tray = new Tray(icon_path)

    const contextMenu = Menu.buildFromTemplate([
        { label: "Minimize to tray", click: to_tray              },
        { label: "Show Window",      click: from_tray            },
        { label: "Close",            click: () => { app.quit(); }},
    ])
    
    tray.setTitle(lang[1]);
    tray.setToolTip(lang[1]);
    tray.setContextMenu(contextMenu);
    tray.on("click", from_tray);

    ipcMain.on("toMain_alwaysOnTop", () => {
        always_on_top = !always_on_top;
        win.setAlwaysOnTop(always_on_top, "screen");
    })

    ipcMain.on("toMain_manualClose", () => { app.exit(0); });

    ipcMain.on("toMain_applied", () => {
        let notification = new Notification({
            title: lang[42],
            body: "",
            icon: icon_path,
        })
        notification.show();

        setTimeout(() => {
            notification.close();
        }, 3000);
    });

    win.webContents.on("render-process-gone", function(event, detailed) {
        if (detailed.reason == "crashed") {
            app.relaunch({ args: process.argv.slice(1).concat(["--relaunch"]) });
            async function showCrashedBox() { 
                dialog.showErrorBox(lang[45], lang[46]);
            }

            showCrashedBox();
            app.exit(0);
        }
    });
}

app.setName(lang[0]);
app.setAppUserModelId(app.name);

app.whenReady().then(() => { createWindow() });

app.on('window-all-closed', () => {
    if (process.platform != 'darwin') {
        app.quit();
    }
});