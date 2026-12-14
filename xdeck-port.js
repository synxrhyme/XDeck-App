// Finds the XDeck among the serial ports by asking for its version.
// Windows reports no real USB serial for the composite TinyUSB device, only an instance id that
// depends on the USB socket, so the "serialNumber" of a port cannot identify the XDeck.
// shortcut: probes every Espressif port (VID 303A), so another ESP32 board running its own sketch also
// gets a get-version line once per poll while the XDeck is unplugged; give the firmware its own PID if that matters.
const { SerialPort, ReadlineParser } = require("serialport");

const ESPRESSIF_VID = "303a";
const PROBE_MS = 1000;

function isVersionMessage(msg) {
    return msg && (msg.type == "version" || msg.header == "version_update") && typeof msg.version == "string";
}

// Resolves true if the port answers get-version like an XDeck (old and new firmware).
function probe(path) {
    return new Promise((resolve) => {
        let done = false;
        const port = new SerialPort({ path, baudRate: 115200 }, (err) => {
            if (err) { return finish(false); }                  // busy or vanished
            port.write(JSON.stringify({ type: "get-version" }) + "\n");
        });
        const timer = setTimeout(() => finish(false), PROBE_MS);

        function finish(ok) {
            if (done) { return; }
            done = true;
            clearTimeout(timer);
            if (port.isOpen) { port.close(() => resolve(ok)); } else { resolve(ok); }
        }

        port.on("error", () => finish(false));
        port.pipe(new ReadlineParser({ delimiter: "\n" })).on("data", (line) => {
            try { if (isVersionMessage(JSON.parse(line))) { finish(true); } } catch { /* not JSON */ }
        });
    });
}

// Returns the COM path of the XDeck or null. `preferred` (last known path) is tried first.
async function findXDeck(preferred) {
    const ports = (await SerialPort.list().catch(() => []))
        .filter((p) => (p.vendorId || "").toLowerCase() == ESPRESSIF_VID)
        .sort((a, b) => (b.path == preferred) - (a.path == preferred));

    for (const p of ports) {
        if (await probe(p.path)) { return p.path; }
    }
    return null;
}

module.exports = { findXDeck, isVersionMessage, ESPRESSIF_VID };
