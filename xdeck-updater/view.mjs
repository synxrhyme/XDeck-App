const { SerialPort, ReadlineParser } = window.require('serialport');
const fs              = window.require('fs');
const path            = window.require("path");
const crypto          = window.require("crypto");
const { ipcRenderer } = window.require("electron");
const { spawn }       = window.require('child_process');
const { fileURLToPath } = window.require("url");

const assets_path = path.join(fileURLToPath(new URL(".", import.meta.url)), "..", "resources", "assets");

const main_config_path = path.join(process.env.XDECK_DATA, "config.json");
const main_config = JSON.parse(fs.readFileSync(main_config_path, "utf-8"));

const lang_path = path.join(assets_path, "lang", main_config.lang_name + ".lang");
const lang = fs.readFileSync(lang_path, "utf-8").split(/\r?\n/);

// Central updater settings (server URL, flash offset, baud rate).
const updater_config = JSON.parse(fs.readFileSync(path.join(assets_path, "updater-config.json"), "utf-8"));
const SERVER_URL   = updater_config.server_url;
const FLASH_OFFSET = updater_config.flash_offset || "0x10000";
const FLASH_BAUD   = String(updater_config.flash_baud || 921600);
// Firmware must be signed with the matching private key (sign.js in the XDeck-Firmware-Server repo); public key ships with the app.
const SIGNING_KEY  = fs.readFileSync(path.join(assets_path, "firmware-signing.pub.pem"), "utf-8");
// Highest serial protocol this app speaks; newer firmware needs an app update first.
const APP_PROTO    = 2;

// Windows cannot run an exe from inside app.asar; the packaged app keeps it unpacked next to it (forge.config.js).
const esptool_path = path.join(assets_path, "esptool.exe").replace("app.asar" + path.sep, "app.asar.unpacked" + path.sep);
const temp_path    = path.join(process.env.XDECK_DATA, "temp");
const { findXDeck } = window.require(path.join(assets_path, "..", "..", "xdeck-port.js"));

// ESP32-S3 ROM download mode shows up as USB-Serial-JTAG (VID 303A, PID 1001) on a new COM port.
const ESPRESSIF_VID    = "303a";
const ROM_DOWNLOAD_PID = "1001";

const SERVER_CONNECT_TIMEOUT  = 10000;
const SERVER_ANSWER_TIMEOUT   = 10000;
const DOWNLOAD_TIMEOUT        = 120000;
const ACK_TIMEOUT             = 5000;
const DOWNLOAD_PORT_TIMEOUT   = 20000;
const RECONNECT_TIMEOUT       = 60000;
const REPLUG_HINT_DELAY       = 10000;
const VERSION_ANSWER_TIMEOUT  = 2000;

const log_line = document.getElementById("log");
const status_log = document.getElementById("updater-status");
const pre_version = document.getElementById("pre-version");
const version_log = document.getElementById("version");
const pre_newest_version = document.getElementById("pre-newest-version");
const newest_version_log = document.getElementById("newest-version");
const update_check_span = document.getElementById("update-check-span");
const pre_connection_status_log = document.getElementById("pre-connection-status");
const connection_status_log = document.getElementById("connection-status");

const COLOR_OK    = "var(--success)";
const COLOR_ERROR = "var(--danger)";
const COLOR_WAIT  = "var(--text-2)";

pre_version.innerHTML = lang[49];
version_log.innerHTML = lang[50];
pre_newest_version.innerHTML = lang[54];
newest_version_log.innerHTML = lang[50];
update_check_span.innerHTML = lang[51];

class UpdateError extends Error {}

// ---------------------------------------------------------------- waiting for messages

// Promises that resolve when a matching message arrives (or reject on timeout).
function createWaiters() {
    const list = new Set();

    return {
        wait(match, ms, timeout_message) {
            return new Promise((resolve, reject) => {
                const waiter = { match, resolve, reject };
                waiter.timer = setTimeout(() => {
                    list.delete(waiter);
                    reject(new UpdateError(timeout_message));
                }, ms);
                list.add(waiter);
            });
        },
        dispatch(message) {
            for (const waiter of [...list]) {
                if (waiter.match(message)) {
                    clearTimeout(waiter.timer);
                    list.delete(waiter);
                    waiter.resolve(message);
                }
            }
        },
        failAll(message) {
            for (const waiter of [...list]) {
                clearTimeout(waiter.timer);
                list.delete(waiter);
                waiter.reject(new UpdateError(message));
            }
        }
    };
}

const serialWaiters = createWaiters();
const serverWaiters = createWaiters();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isVersionMessage(message) {
    return (message.type == "version" || message.header == "version_update") && typeof message.version == "string";
}

// ---------------------------------------------------------------- serial connection

let serialPort = null;
let port_id;

let currently_connected = false;
let connecting = false;
let scanning_active = true;
let first_time_error = true;

let device_version = null;
let device_hw = 1;   // firmware before 0.1.1 does not report hw: those are all revision 1
let newest_version;

let ws = null;
let checking_for_updates = false;
let updating = false;
let loading_interval;

function connectXDeck() {
    connecting = true;

    const port = new SerialPort({ path: port_id, baudRate: 115200 });
    const parser = port.pipe(new ReadlineParser({ delimiter: "\n" }));
    serialPort = port;

    port.on('open', () => {
        connecting = false;
        currently_connected = true;
        first_time_error = true;

        setStatusConnected();
        ipcRenderer.send("toMain_connected");
        console.log("opened port " + port_id);

        queryVersion().catch((error) => console.warn(error.message));
    });

    parser.on('data', handleLine);

    port.on('close', () => {
        connecting = false;
        currently_connected = false;
        if (serialPort === port) {
            serialPort = null;
        }

        setStatusNotConnected();
        ipcRenderer.send("toMain_disconnected");

        serialWaiters.dispatch({ type: "__closed" });
    });

    port.on('error', (error) => {
        connecting = false;
        console.warn(error.message);

        if (error.message.includes("Access denied") && first_time_error) {
            setStatusError();
            first_time_error = false;
        }

        if (port.isOpen) {
            port.close();
        }
    });
}

// Called once per complete line ("\n"), so JSON split over several chunks arrives in one piece.
function handleLine(line) {
    line = line.trim();
    if (!line) {
        return;
    }

    let message;
    try {
        message = JSON.parse(line);
    }
    catch (error) {
        console.warn("ignored non-JSON line: " + line);
        return;
    }

    if (isVersionMessage(message)) {
        device_version = message.version;
        device_hw = Number(message.hw) || 1;
        version_log.textContent = device_version;
    }
    else if (message.type == "error") {
        console.warn("XDeck error:", message);
    }

    serialWaiters.dispatch(message);
}

function sendToXDeck(object) {
    if (!serialPort || !serialPort.isOpen) {
        return false;
    }

    serialPort.write(JSON.stringify(object) + "\n");
    return true;
}

// Asks the device for its version (up to 3 tries). Resolves with the version string.
async function queryVersion() {
    await sleep(750);

    for (let attempt = 0; attempt < 3; attempt++) {
        const answer = serialWaiters.wait(isVersionMessage, VERSION_ANSWER_TIMEOUT, lang[50]);

        if (!sendToXDeck({ type: "get-version" })) {
            answer.catch(() => {});
            throw new UpdateError(lang[77]);
        }

        try {
            return (await answer).version;
        }
        catch (error) {
            console.warn("no version answer, attempt " + (attempt + 1));
        }
    }

    throw new UpdateError(lang[50]);
}

function closePort() {
    return new Promise((resolve) => {
        if (!serialPort || !serialPort.isOpen) {
            return resolve();
        }

        serialPort.close(() => resolve());
    });
}

async function check_ports() {
    if (!scanning_active || currently_connected || connecting) {
        return;
    }

    connecting = true;   // blocks overlapping probes
    const found = await findXDeck(port_id).catch(() => null);
    connecting = false;

    if (found && scanning_active && !currently_connected && !connecting) {
        port_id = found;
        connectXDeck();
    }
}

function disconnectXDeck() {
    scanning_active = false;

    if (serialPort && serialPort.isOpen) {
        serialPort.close();
    }
}

// ---------------------------------------------------------------- UI helpers

function setStatusConnected() {
    status_log.style.color = COLOR_OK;
    status_log.innerHTML = lang[11];
}

function setStatusError() {
    status_log.style.color = COLOR_ERROR;
    status_log.innerHTML = lang[10];
}

function setStatusNotConnected() {
    status_log.style.color = "";
    status_log.innerHTML = lang[9];
}

function setServerStatus(text, color) {
    pre_connection_status_log.innerHTML = lang[56];
    connection_status_log.style.color = color;
    connection_status_log.innerHTML = text;
}

function showLog(text, color) {
    log_line.style.color = color || "";
    log_line.textContent = text;
}

function setButtonBusy(busy) {
    clearInterval(loading_interval);

    if (!busy) {
        update_check_span.style.color = "";
        update_check_span.innerHTML = lang[51];
        return;
    }

    let dots = 0;
    
    update_check_span.innerHTML = lang[55];

    loading_interval = setInterval(() => {
        dots = (dots + 1) % 4;
        update_check_span.innerHTML = lang[55] + ".".repeat(dots);
    }, 500);
}

// Status line in the "XDeck is updating" popup (forwarded by main.js).
function popupStatus(text, state = "progress") {
    ipcRenderer.send("toMain_update-status", { text, state });
}

// ---------------------------------------------------------------- router hooks (app/router.mjs)

// Shown: release the device layer's port (this page opens it itself) and start looking for the XDeck.
export function onShow() {
    ipcRenderer.send("toMain_device-stop");
    scanning_active = true;
}

// Hidden: never during an update; otherwise free the port for the other views.
export async function onHide() {
    if (updating) {
        return false;
    }

    disconnectXDeck();
    closeServer();
    await sleep(50);   // let the port close before the device layer reopens it
    return true;
}

// ---------------------------------------------------------------- update server

function openServer() {
    return new Promise((resolve, reject) => {
        let socket;

        try {
            socket = new WebSocket(SERVER_URL);
        }
        catch (error) {
            return reject(new UpdateError(lang[59]));
        }

        ws = socket;

        const timer = setTimeout(() => {
            socket.close();
            reject(new UpdateError(lang[69]));
        }, SERVER_CONNECT_TIMEOUT);

        socket.addEventListener("open", () => {
            clearTimeout(timer);
            resolve(socket);
        });

        socket.addEventListener("error", (error) => {
            console.warn(error);
            clearTimeout(timer);
            reject(new UpdateError(lang[59]));
        });

        socket.addEventListener("close", () => {
            serverWaiters.failAll(lang[59]);
        });

        socket.addEventListener("message", (event) => {
            try {
                serverWaiters.dispatch(JSON.parse(event.data.toString()));
            }
            catch (error) {
                console.warn(error);
            }
        });
    });
}

function closeServer() {
    if (ws && ws.readyState != WebSocket.CLOSED && ws.readyState != WebSocket.CLOSING) {
        ws.close();
    }
    ws = null;
}

function serverRequest(request, match, ms, timeout_message) {
    const answer = serverWaiters.wait(match, ms, timeout_message);
    ws.send(JSON.stringify(request));
    return answer;
}

// ---------------------------------------------------------------- update flow

// -1 if a < b, 0 if equal, 1 if a > b ("0.1.10" > "0.1.9").
function verifySignature(buffer, signature) {
    try {
        return typeof signature == "string" && crypto.verify(null, buffer, SIGNING_KEY, Buffer.from(signature, "base64"));
    }
    catch (error) {
        console.warn(error);
        return false;
    }
}

function compareVersions(a, b) {
    const pa = String(a).split(".");
    const pb = String(b).split(".");

    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const na = parseInt(pa[i] || "0", 10);
        const nb = parseInt(pb[i] || "0", 10);

        if (isNaN(na) || isNaN(nb)) {
            return String(a).localeCompare(String(b));
        }
        if (na != nb) {
            return na < nb ? -1 : 1;
        }
    }

    return 0;
}

async function checkForUpdates() {
    if (checking_for_updates || updating) {
        return;
    }

    checking_for_updates = true;
    setButtonBusy(true);
    showLog("");
    setServerStatus(lang[57], COLOR_WAIT);

    try {
        await openServer();
        setServerStatus(lang[58], COLOR_OK);

        const answer = await serverRequest({ type: "get_version" }, (m) => m.type == "version_update", SERVER_ANSWER_TIMEOUT, lang[69]);
        newest_version = answer.body && answer.body.version;

        if (!newest_version) {
            throw new UpdateError(lang[69]);
        }

        newest_version_log.textContent = newest_version;
        ipcRenderer.send("toMain_dialog-set-last-xdeck-version", { data: newest_version });

        if (!currently_connected) {
            showLog(lang[77], COLOR_ERROR);
            return;
        }

        // Unknown device version (no answer) -> update anyway.
        if (device_version && compareVersions(newest_version, device_version) <= 0) {
            showLog(lang[68], COLOR_OK);
            return;
        }
        if (Array.isArray(answer.body.hw) && !answer.body.hw.includes(device_hw)) {
            showLog(lang[105], COLOR_ERROR);
            return;
        }
        if (answer.body.proto > APP_PROTO) {
            showLog(lang[106], COLOR_ERROR);
            return;
        }

        setButtonBusy(false);
        await runUpdate(newest_version);
    }
    catch (error) {
        console.warn(error);

        if (ws === null || ws.readyState != WebSocket.OPEN) {
            setServerStatus(lang[59], COLOR_ERROR);
        }
        showLog(error instanceof UpdateError ? error.message : String(error), COLOR_ERROR);
    }
    finally {
        closeServer();
        setButtonBusy(false);
        checking_for_updates = false;
    }
}

async function runUpdate(version) {
    if (!/^[0-9A-Za-z._-]+$/.test(version)) {
        throw new UpdateError(lang[70]);
    }

    updating = true;
    ipcRenderer.send("toMain_dialog-updating-xdeck");

    let update_path = null;

    try {
        // 1. download
        popupStatus(lang[60]);
        const answer = await serverRequest(
            { type: "get_update", version },
            (m) => m.type == "update" || m.type == "error",
            DOWNLOAD_TIMEOUT,
            lang[70]
        );

        if (answer.type == "error" || !answer.data) {
            throw new UpdateError(lang[70] + (answer.message ? " (" + answer.message + ")" : ""));
        }

        const buffer = Buffer.from(answer.data, "base64");

        if (answer.sha256 && crypto.createHash("sha256").update(buffer).digest("hex") != answer.sha256) {
            throw new UpdateError(lang[76]);
        }
        if (!verifySignature(buffer, answer.signature)) {
            throw new UpdateError(lang[107]);
        }
        // Every ESP32 app image starts with the magic byte 0xE9.
        if (buffer.length < 1024 || buffer[0] != 0xE9) {
            throw new UpdateError(lang[70]);
        }

        closeServer();

        fs.mkdirSync(temp_path, { recursive: true });
        update_path = path.join(temp_path, version + ".bin");
        fs.writeFileSync(update_path, buffer);
        console.log("wrote update to " + update_path);

        // 2. download mode
        if (!currently_connected) {
            throw new UpdateError(lang[77]);
        }

        popupStatus(lang[61]);
        const ports_before = new Set((await SerialPort.list().catch(() => [])).map((p) => p.path));

        scanning_active = false;
        const ack = serialWaiters.wait(
            (m) => (m.type == "ack" && m.cmd == "enter-download-mode") || m.type == "__closed",
            ACK_TIMEOUT,
            lang[71]
        );
        sendToXDeck({ type: "enter-download-mode" });
        await ack;      // firmware < 0.1.0 sends no ack, the port closing counts as well
        await closePort();

        // 3. find the ROM download port
        popupStatus(lang[62]);
        const download_port = await findDownloadPort(ports_before);
        console.log("download port: " + download_port);

        // 4. flash
        popupStatus(lang[63] + " 0 %");
        const reset_ok = await flash(download_port, update_path);

        // 5. wait for the XDeck to come back and check the version.
        // If the reset failed or the chip stays in download mode, unplugging it (power-on reset) helps.
        popupStatus(reset_ok ? lang[64] : lang[78]);
        device_version = null;
        version_log.innerHTML = lang[50];

        const hint_timer = setTimeout(() => popupStatus(lang[78]), REPLUG_HINT_DELAY);
        const reconnected = serialWaiters.wait(isVersionMessage, RECONNECT_TIMEOUT, lang[74]);
        scanning_active = true;

        let new_version;
        try {
            new_version = (await reconnected).version;
        }
        finally {
            clearTimeout(hint_timer);
        }

        if (new_version != version) {
            throw new UpdateError(lang[75] + " (" + new_version + ")");
        }

        saveXDeckVersion(version);

        popupStatus(lang[65], "success");
        showLog(lang[65], COLOR_OK);

        setTimeout(() => ipcRenderer.send("toMain_dialog-close"), 3000);
    }
    catch (error) {
        console.warn(error);

        const message = error instanceof UpdateError ? error.message : String(error);
        popupStatus(lang[66] + " " + message, "error");
        showLog(lang[66] + " " + message, COLOR_ERROR);
    }
    finally {
        scanning_active = true;
        updating = false;
        ipcRenderer.send("toMain_update-finished");

        if (update_path) {
            fs.rm(update_path, { force: true }, () => {});
        }
    }
}

// Waits for a new Espressif port that is not the XDeck itself (ROM download mode).
async function findDownloadPort(ports_before) {
    const deadline = Date.now() + DOWNLOAD_PORT_TIMEOUT;

    while (Date.now() < deadline) {
        const ports = await SerialPort.list().catch(() => []);

        const fresh = ports.filter((p) =>
            (p.vendorId || "").toLowerCase() == ESPRESSIF_VID &&
            !ports_before.has(p.path)
        );

        const pick = fresh.find((p) => (p.productId || "").toLowerCase() == ROM_DOWNLOAD_PID) || fresh[0];

        if (pick) {
            await sleep(500);   // give the driver a moment
            return pick.path;
        }

        await sleep(250);
    }

    throw new UpdateError(lang[72]);
}

function flash(port, file) {
    return new Promise((resolve, reject) => {
        const args = [
            "--chip", "esp32s3",
            "--port", port,
            "--baud", FLASH_BAUD,
            "--before", "no_reset",
            "--after", "hard_reset",
            "write_flash", "-z", FLASH_OFFSET, file
        ];

        let child;
        try {
            child = spawn(esptool_path, args, { windowsHide: true });
        }
        catch (error) {
            return reject(new UpdateError(lang[73] + " " + error.message));
        }

        let output = "";

        const onData = (chunk) => {
            const text = chunk.toString();
            output = (output + text).slice(-8000);

            const percents = [...text.matchAll(/\((\d+)\s*%\)/g)];
            if (percents.length) {
                popupStatus(lang[63] + " " + percents[percents.length - 1][1] + " %");
            }
        };

        child.stdout.on("data", onData);
        child.stderr.on("data", onData);

        child.on("error", (error) => {
            reject(new UpdateError(lang[73] + " " + error.message));
        });

        child.on("close", (code) => {
            console.log(output);

            if (code === 0) {
                return resolve(true);
            }

            // On native USB the port vanishes during "Hard resetting via RTS pin...", and esptool
            // then exits with an error (e.g. PermissionError 13) although the flash was written and
            // verified. The version check after reconnecting is the real proof.
            if (/Hash of data verified/i.test(output)) {
                console.warn("esptool failed after a verified write (reset step), continuing");
                return resolve(false);
            }

            const last_line = output.trim().split(/\r?\n/).pop() || ("exit code " + code);
            reject(new UpdateError(lang[73] + " " + last_line));
        });
    });
}

// Only called after the version was verified on the device.
function saveXDeckVersion(version) {
    const config = JSON.parse(fs.readFileSync(main_config_path, "utf-8"));
    config.xdeck_version = version;
    main_config.xdeck_version = version;
    fs.writeFileSync(main_config_path, JSON.stringify(config));
}

// ---------------------------------------------------------------- start

ipcRenderer.on("toRenderer_disconnect", disconnectXDeck);

ipcRenderer.on("toRenderer_xdeck-firmware-version", (event, data) => {
    if (data.data) {
        newest_version_log.textContent = data.data;
    }
});

document.getElementById("check-for-updates").addEventListener("click", checkForUpdates);

setTimeout(() => {
    ipcRenderer.send("toMain_dialog-get-last-xdeck-version");
}, 100);

setStatusNotConnected();
setInterval(check_ports, 250);
