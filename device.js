// Central device layer: the main process talks to the XDeck service (service/, Rust) over the named pipe
// \\.\pipe\xdeck; the service owns the COM port, so pages only talk IPC.
//   renderer -> main: toMain_device-start, toMain_device-stop, toMain_device-send (JSON object)
//   main -> renderer: toRenderer_device-status ({connected, busy}), toRenderer_device-msg (parsed JSON line),
//                     toRenderer_device-action (output and result of a test run)
// Pipe protocol: service/README.md. The service keeps running when the app closes (button actions, tray).
const net               = require("net");
const fs                = require("fs");
const path              = require("path");
const { spawn, execFile } = require("child_process");

const PIPE         = "\\\\.\\pipe\\xdeck";
const RETRY_MS     = 1000;
const SPAWN_WAIT_MS = 5000;   // after starting the service, give it this long before starting it again
const REQUEST_MS   = 3000;

// Packaged: resources\xdeck-service.exe (forge extraResource). Dev: the cargo build in service\target.
function servicePath(app) {
    if (app.isPackaged) { return path.join(process.resourcesPath, "xdeck-service.exe"); }
    const release = path.join(__dirname, "service", "target", "release", "xdeck-service.exe");
    const debug   = path.join(__dirname, "service", "target", "debug", "xdeck-service.exe");
    return fs.existsSync(release) || !fs.existsSync(debug) ? release : debug;
}

// Executable the service's tray starts for "Open XDeck": the Squirrel stub (stable over updates) if there is one.
function appPath(app) {
    const stub = path.join(path.dirname(process.execPath), "..", path.basename(process.execPath));
    return app.isPackaged && fs.existsSync(stub) ? path.resolve(stub) : process.execPath;
}

function createDevice(app, emit) {
    const exe = servicePath(app);

    let socket = null;
    let buffer = "";
    let timer = null;
    let last_spawn = 0;
    let status = null;          // last status sent to the page
    let device_connected = false;
    let wanted = false;          // a page wants device messages (toMain_device-start)
    let released = false;        // the updater has the COM port
    const waiters = [];
    const test_runs = new Set(); // test runs without a result yet
    let pipe_connected = false;
    let service_info = null;     // { version, exe } from service-hello
    let device_info = null;      // last service-status: { connected, busy, released, port, version }

    // Status page: the whole picture changed.
    function emitService() { emit("service", snapshot(pipe_connected)); }
    function snapshot(running) {
        return { running, pipe: pipe_connected, service: service_info, device: device_info };
    }

    // Is xdeck-service.exe running at all (also when the pipe is not connected)?
    function serviceRunning() {
        if (pipe_connected) { return Promise.resolve(true); }
        if (process.platform != "win32") { return Promise.resolve(false); }
        return new Promise((resolve) => {
            execFile("tasklist", ["/FI", "IMAGENAME eq xdeck-service.exe", "/NH", "/FO", "CSV"], { windowsHide: true },
                (err, stdout) => resolve(!err && /xdeck-service\.exe/i.test(stdout || "")));
        });
    }

    function setStatus(connected, busy = false) {
        if (status && status.connected == connected && status.busy == busy) { return; }
        status = { connected, busy };
        emit("status", status);
    }

    function write(msg) {
        if (!socket || socket.destroyed || socket.connecting) { return false; }
        socket.write(JSON.stringify(msg) + "\n");
        return true;
    }

    function startService() {
        if (process.platform != "win32" || Date.now() - last_spawn < SPAWN_WAIT_MS) { return; }
        last_spawn = Date.now();
        if (!fs.existsSync(exe)) { return console.warn("xdeck-service not found: " + exe); }
        try {
            spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        } catch (err) {
            console.warn("starting xdeck-service failed:", err.message);
        }
    }

    function connect() {
        if (socket) { return; }
        const s = net.connect(PIPE);
        socket = s;
        buffer = "";

        s.on("connect", () => {
            pipe_connected = true;
            emitService();
            // dev (npm start): electron.exe needs the app folder as argument, else it shows Electron's default window
            const app_args = app.isPackaged ? "" : `"${app.getAppPath()}"`;
            write({ type: "service-hello", app_path: appPath(app), app_args, app_version: app.getVersion() });
            write({ type: released ? "service-release-port" : "service-resume-port" });
        });
        s.on("data", (chunk) => {
            buffer += chunk.toString("utf-8");
            let nl;
            while ((nl = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line) { continue; }
                let msg;
                try { msg = JSON.parse(line); } catch { continue; }
                if (msg && typeof msg.type == "string") { handle(msg); }
            }
        });
        s.on("error", (err) => {
            if (err.code == "ENOENT") { startService(); }    // no service running yet
        });
        s.on("close", () => {
            if (socket != s) { return; }
            socket = null;
            device_connected = false;
            const was = pipe_connected;
            pipe_connected = false;
            service_info = null;
            device_info = null;
            if (was) { emitService(); }
            setStatus(false);
            for (const w of waiters.splice(0)) { w.reject(new Error("service gone")); }
            for (const run of test_runs) { emit("action", { type: "service-action-result", run, ok: false, error: "service gone" }); }
            test_runs.clear();
        });
    }

    function handle(msg) {
        if (msg.type == "service-hello") {
            service_info = { version: msg.version, exe: msg.exe };
            emitService();
            // A service from an older app version (another app-<version> folder) is still running: replace it.
            if (app.isPackaged && typeof msg.exe == "string" && path.resolve(msg.exe).toLowerCase() != path.resolve(exe).toLowerCase()) {
                console.log("replacing xdeck-service " + msg.exe);
                write({ type: "service-quit" });
                last_spawn = 0;
            }
            return;
        }
        if (msg.type == "service-status") {
            const was = device_connected;
            device_connected = !!msg.connected;
            device_info = { connected: !!msg.connected, busy: !!msg.busy, released: !!msg.released, port: msg.port || null, version: msg.version || null };
            emitService();
            setStatus(device_connected, !!msg.busy);
            if (device_connected && !was && wanted) { write({ type: "get-config" }); }
            return;
        }
        if (msg.type == "service-action-output" || msg.type == "service-action-result") {
            if (msg.type == "service-action-result") { test_runs.delete(msg.run); }
            emit("action", msg);
            return;
        }
        const i = waiters.findIndex((w) => w.match(msg));
        if (i >= 0) { waiters.splice(i, 1)[0].resolve(msg); return; }
        if (msg.type.startsWith("service-")) { return; }
        emit("msg", msg);
    }

    // Sends a service-* message and resolves with the first answer that `match`es.
    function request(msg, match) {
        return new Promise((resolve, reject) => {
            const waiter = { match, resolve, reject };
            if (!write(msg)) { return reject(new Error("service not connected")); }
            waiters.push(waiter);
            setTimeout(() => {
                const i = waiters.indexOf(waiter);
                if (i >= 0) { waiters.splice(i, 1); reject(new Error("service timeout")); }
            }, REQUEST_MS);
        });
    }

    timer = setInterval(connect, RETRY_MS);
    connect();

    return {
        // A page wants the device: report the current status and the config.
        start() {
            wanted = true;
            status = null;
            if (released) { released = false; write({ type: "service-resume-port" }); }
            setStatus(device_connected);
            if (device_connected) { write({ type: "get-config" }); }
        },
        // Frees the COM port for the firmware updater, which opens it itself; start() takes it back.
        stop() {
            wanted = false;
            released = true;
            write({ type: "service-release-port" });
        },
        send(msg) { write(msg); },

        // Button actions live only on the PC (never on the device); the service owns actions.json.
        async getActions() {
            const answer = await request({ type: "service-get-actions" }, (m) => m.type == "service-actions");
            return answer.actions || {};
        },
        async setActions(actions) {
            const answer = await request({ type: "service-set-actions", actions },
                (m) => m.type == "service-ack" && m.cmd == "service-set-actions");
            if (!answer.ok) { throw new Error("service could not save actions"); }
        },
        // Test run: true if the service started it; output and result follow as "action" messages with this `run`.
        async runAction(run, action) {
            test_runs.add(run);
            try {
                const answer = await request({ type: "service-run-action", run, action },
                    (m) => m.type == "service-ack" && m.cmd == "service-run-action");
                if (!answer.ok) { test_runs.delete(run); }
                return !!answer.ok;
            } catch (err) {
                test_runs.delete(run);
                throw err;
            }
        },
        // Stops one test command, or without `run` ends whatever tests still run in the background.
        stopAction(run) { write(run === undefined ? { type: "service-stop-action" } : { type: "service-stop-action", run }); },
        async listPorts() {
            const answer = await request({ type: "service-list-ports" }, (m) => m.type == "service-ports");
            return answer.ports || [];
        },
        // Status page: { running, pipe, service: { version, exe }, device: { connected, busy, released, port, version } }
        async serviceState() {
            return snapshot(await serviceRunning());
        },
        // Status page "start service": start it now, without the usual wait between attempts.
        startService() {
            last_spawn = 0;
            startService();
            connect();
        },
        dispose() {
            clearInterval(timer);
            if (socket) { socket.destroy(); }
        },
    };
}

module.exports = { createDevice };
