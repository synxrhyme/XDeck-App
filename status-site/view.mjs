// Status view: is the XDeck service (Rust) running, is the app connected to it, does it have the XDeck?
// Data comes from the device layer in main (device.js); app/router.mjs shows the view.
import { service } from "../resources/assets/device.mjs";

const fs = window.require("fs");
const path = window.require("path");
const { fileURLToPath } = window.require("url");

const assets_path = path.join(fileURLToPath(new URL(".", import.meta.url)), "..", "resources", "assets");
const main_config = JSON.parse(fs.readFileSync(path.join(process.env.XDECK_DATA, "config.json"), "utf-8"));
const lang = fs.readFileSync(path.join(assets_path, "lang", main_config.lang_name + ".lang"), "utf-8").split(/\r?\n/);

const REFRESH_MS = 2000;   // the "running" check (tasklist) is only needed while the pipe is down

const $ = (id) => document.getElementById(id);

$("service-label").textContent = lang[111];
$("pipe-label").textContent = lang[114];
$("device-label").textContent = lang[117];
$("service-version-label").textContent = lang[121];
$("service-exe-label").textContent = lang[122];
$("port-label").textContent = lang[123];
$("firmware-label").textContent = lang[124];
$("service-start").textContent = lang[120];

function setState(id, state, text) {
    $(id).dataset.state = state;
    $(id).querySelector(".text").textContent = text;
}

function render(s) {
    setState("service-state", s.running ? "ok" : "error", lang[s.running ? 112 : 113]);
    setState("pipe-state", s.pipe ? "ok" : "error", lang[s.pipe ? 115 : 116]);

    const d = s.device;
    if (!s.pipe || !d) { setState("device-state", "", lang[125]); }
    else if (d.connected) { setState("device-state", "ok", lang[115]); }
    else if (d.released) { setState("device-state", "warn", lang[118]); }
    else if (d.busy) { setState("device-state", "error", lang[119]); }
    else { setState("device-state", "error", lang[116]); }

    $("service-version").textContent = s.service?.version || lang[125];
    $("service-exe").textContent = s.service?.exe || lang[125];
    $("service-exe").title = s.service?.exe || "";
    $("port").textContent = d?.port || "–";
    $("firmware").textContent = d?.version || "–";
    $("service-start").hidden = s.running;
}

async function refresh() {
    try { render(await service.state()); } catch (err) { console.warn("service state:", err); }
}

let timer = null;
service.onChange(() => { if (timer) { refresh(); } });
$("service-start").addEventListener("click", () => { service.start(); setTimeout(refresh, 1000); });

export function onShow() {
    refresh();
    clearInterval(timer);
    timer = setInterval(refresh, REFRESH_MS);
}

export function onHide() {
    clearInterval(timer);
    timer = null;
}
