# xdeck-service

Small Windows tray program between the XDeck app and the XDeck:

- holds the XDeck's COM port open, so no other program can use it while the service runs,
- runs the PC-side button actions (open program/file/URL, run a command, play a sound), also when the app is closed,
- bridges the app to the device over the named pipe `\\.\pipe\xdeck`.

Keybinds are not handled here: the XDeck types them itself over USB-HID.

## Build

    cargo build --release        # or from the app folder: npm run service

The Visual C++ runtime is linked in (`../.cargo/config.toml`), so the exe also starts on PCs without the
Visual C++ Redistributable (fresh Windows, Windows Sandbox).

`npm run package/make/publish` builds it automatically (forge `generateAssets` hook) and ships it as
`resources\xdeck-service.exe`. The app starts it when it cannot reach the pipe. The service registers itself in
`HKCU\...\CurrentVersion\Run` ("XDeck Service"); the tray menu can switch that off. Only one instance runs per user.

Files in `%APPDATA%\XDeck`: `actions.json` (button actions, owned by the service), `service.json` (autostart,
path of the app for "Open XDeck"), `service.log`.

## Pipe protocol

One JSON object per line (`\n`), the same format as the firmware's serial protocol.

Client to service: every message whose `type` does **not** start with `service-` goes to the XDeck unchanged
(`get-config`, `update-btn3`, ...). If no XDeck is connected the client gets
`{"type":"service-error","cmd":"<type>","message":"not connected"}`.

Service to client: every line the XDeck sends (`config`, `ack`, `event`, ...) goes to every client, plus:

| client sends | service answers |
|---|---|
| `{"type":"service-hello","app_path":"C:\\...\\XDeck.exe"}` | `{"type":"service-hello","version":"0.1.0","exe":"C:\\...\\xdeck-service.exe"}` and a `service-status` |
| `{"type":"service-get-status"}` | `{"type":"service-status","connected":true,"busy":false,"released":false,"port":"COM5","version":"0.1.2"}` (also sent to all clients on every change) |
| `{"type":"service-release-port"}` | closes the port and stops looking for the XDeck (firmware update); taken back on `service-resume-port` or when this client disconnects |
| `{"type":"service-resume-port"}` | takes the port back |
| `{"type":"service-get-actions"}` | `{"type":"service-actions","actions":{"1":{"type":"app","value":"C:\\..."}}}` |
| `{"type":"service-set-actions","actions":{...}}` | `{"type":"service-ack","cmd":"service-set-actions","ok":true}` |
| `{"type":"service-run-action","run":1,"action":{"type":"command","value":"ping localhost"}}` | `service-ack`, then runs the action once (test button): `{"type":"service-action-output","run":1,"text":"..."}` per line a command prints, and one `{"type":"service-action-result","run":1,"ok":true,"code":0}` at the end (`code` is null for `app` and `sound`; `"error":"..."` if it could not start). `run` is any value the client picks, only this client gets the messages |
| `{"type":"service-stop-action","run":1}` | stops this test command and everything it started; its result then has `"stopped":true` |
| `{"type":"service-stop-action"}` | the client is done testing: ends what its test commands still run in the background, programs with a visible window stay open. Also happens on the next test and when the client disconnects |
| `{"type":"service-list-ports"}` | `{"type":"service-ports","ports":[{"path":"COM7","vid":"303a","pid":"1001"}]}` (USB serial ports; the updater finds the ROM download port with it) |
| `{"type":"service-quit"}` | the service exits (the app uses this to replace a service from an older app version) |

Action types: `keybind` (device only, ignored here), `app`, `command` (run through `cmd /c` without a window, with `"window":true` through `cmd /k` in a visible window),
`sound` (mp3, wav, ogg, flac, m4a). Failed actions of a key press show a Windows notification and go to `service.log`.
