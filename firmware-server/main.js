// XDeck firmware update server. Protocol: vault note xdeck-schnittstelle (Update-Server).
const { WebSocketServer } = require("ws");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const config_path   = path.join(__dirname, "config.json");
const versions_path = path.join(__dirname, "versions");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";   // "127.0.0.1" once only the Cloudflare tunnel should reach it

const MAX_MESSAGE_BYTES  = 4096;              // clients only send small JSON
const DOWNLOADS_PER_IP   = 5;
const DOWNLOAD_WINDOW_MS = 10 * 60 * 1000;

let config = readConfig();

// version -> { sha256, signature, data }. Published versions never change; a replaced .bin needs a restart.
const cache = new Map();
// ip -> timestamps of recent downloads
const downloads = new Map();

function readConfig() {
    const c = JSON.parse(fs.readFileSync(config_path, "utf-8"));
    if (typeof c.version != "string") {
        throw new Error("config.json: version missing");
    }
    return c;
}

function loadVersion(version) {
    if (cache.has(version)) {
        return cache.get(version);
    }

    const bin_path = path.join(versions_path, version + ".bin");
    const buffer = fs.readFileSync(bin_path);
    // Unsigned firmware is never served: the app refuses it anyway.
    const signature = fs.readFileSync(bin_path + ".sig", "utf-8").trim();

    const entry = {
        sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
        signature,
        data: buffer.toString("base64")
    };
    cache.set(version, entry);
    return entry;
}

// shortcut: trusts cf-connecting-ip, which only Cloudflare sets reliably; with the port open directly a client can fake it.
function clientIp(request) {
    return request.headers["cf-connecting-ip"] || request.socket.remoteAddress;
}

function allowDownload(ip, now) {
    const recent = (downloads.get(ip) || []).filter((t) => now - t < DOWNLOAD_WINDOW_MS);
    if (recent.length >= DOWNLOADS_PER_IP) {
        downloads.set(ip, recent);
        return false;
    }
    recent.push(now);
    downloads.set(ip, recent);
    return true;
}

function send(ws, message) {
    ws.send(JSON.stringify(message));
}

function sendError(ws, message) {
    send(ws, { type: "error", message });
}

function handleMessage(ws, ip, data) {
    let message;
    try {
        message = JSON.parse(data);
    } catch (error) {
        return sendError(ws, "invalid json");
    }

    if (message.type == "get_version") {
        send(ws, {
            type: "version_update",
            body: { version: config.version, proto: config.proto, hw: config.hw }
        });
        return;
    }

    if (message.type == "get_update") {
        const version = String(message.version);

        // Only plain version names, so nobody can read files outside versions/ ("../").
        if (!/^[0-9A-Za-z._-]+$/.test(version) || version.includes("..")) {
            return sendError(ws, "invalid version");
        }
        if (!allowDownload(ip, Date.now())) {
            console.log("rate limited: " + ip);
            return sendError(ws, "too many downloads");
        }

        let entry;
        try {
            entry = loadVersion(version);
        } catch (error) {
            console.error(error.message);
            return sendError(ws, "version not found");
        }

        send(ws, { type: "update", version, sha256: entry.sha256, signature: entry.signature, data: entry.data });
        console.log("sent update " + version + " to " + ip);
        return;
    }

    sendError(ws, "unknown type");
}

const wss = new WebSocketServer({ port: PORT, host: HOST, maxPayload: MAX_MESSAGE_BYTES });

wss.on("connection", (ws, request) => {
    const ip = clientIp(request);

    ws.on("error", (error) => console.error(ip + ": " + error.message));
    ws.on("message", (data) => handleMessage(ws, ip, data));
});

wss.on("listening", () => console.log("listening on " + HOST + ":" + PORT + ", version " + config.version));

// Re-reads config.json every 10 s, so a new version can be published without a restart.
setInterval(() => {
    try {
        const next = readConfig();
        if (next.version != config.version) {
            console.log("version is now " + next.version);
        }
        config = next;
    } catch (error) {
        console.error(error.message);
    }

    // forget old download counts
    const now = Date.now();
    for (const [ip, times] of downloads) {
        if (times.every((t) => now - t >= DOWNLOAD_WINDOW_MS)) {
            downloads.delete(ip);
        }
    }
}, 10000);
