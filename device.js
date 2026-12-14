// Central device layer: the main process owns the XDeck connection, pages only talk IPC.
//   renderer -> main: toMain_device-start, toMain_device-send (JSON object)
//   main -> renderer: toRenderer_device-status ({connected, busy}), toRenderer_device-msg (parsed JSON line)
// shortcut: talks USB-serial directly; when the Rust service exists, swap this transport for the named pipe \\.\pipe\xdeck.
const { SerialPort, ReadlineParser } = require("serialport");
const { findXDeck }                  = require("./xdeck-port");

const POLL_MS = 1000;

function createDevice(emit) {
    let port = null;
    let last_path = null;
    let probing = false;
    let timer = null;
    let status = null;

    function setStatus(connected, busy = false) {
        if (status && status.connected == connected && status.busy == busy) { return; }
        status = { connected, busy };
        emit("status", status);
    }

    function send(msg) {
        if (port && port.isOpen) { port.write(JSON.stringify(msg) + "\n"); }
    }

    async function poll() {
        if (port || probing) { return; }
        probing = true;
        const path = await findXDeck(last_path).finally(() => { probing = false; });
        if (!path || port || !timer) { return setStatus(false); }
        last_path = path;

        const p = new SerialPort({ path, baudRate: 115200 }, (err) => {
            if (err) { port = null; return setStatus(false, true); }   // usually: another program holds the COM port
            setStatus(true);
            send({ type: "get-config" });
        });
        port = p;
        p.pipe(new ReadlineParser({ delimiter: "\n" })).on("data", (line) => {
            let msg;
            try { msg = JSON.parse(line); } catch { return; }          // firmware v2 only sends JSON; ignore anything else
            if (msg && typeof msg.type == "string") { emit("msg", msg); }
        });
        p.on("close", () => { if (port == p) { port = null; setStatus(false); } });
        p.on("error", () => {});
    }

    return {
        start() {
            status = null;                                             // always report the current status to a fresh page
            if (port && port.isOpen) { setStatus(true); send({ type: "get-config" }); }
            if (!timer) { timer = setInterval(poll, POLL_MS); poll(); }
        },
        // Releases the port, e.g. for the firmware updater, which opens it itself.
        stop() {
            clearInterval(timer);
            timer = null;
            if (port && port.isOpen) { port.close(); }
            port = null;
            status = null;
        },
        send,
    };
}

module.exports = { createDevice };
