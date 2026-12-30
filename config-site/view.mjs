import { createDeckScene } from "./scene.mjs";
import { device, actions as actionStore } from "../resources/assets/device.mjs";
import { setColorLabels } from "../resources/assets/color-picker.mjs";

const fs = window.require("fs");
const path = window.require("path");
const { fileURLToPath } = window.require("url");

const here = fileURLToPath(new URL(".", import.meta.url));
const assets = path.join(here, "..", "resources", "assets");
const main_config = JSON.parse(fs.readFileSync(path.join(process.env.XDECK_DATA, "config.json"), "utf-8"));
const readLang = (file) => fs.readFileSync(path.join(assets, "lang", file), "utf-8").split(/\r?\n/);
const lang = readLang(main_config.lang_name + ".lang");
const keys_lang = readLang(main_config.lang_name + "_keys.lang");

// HID usage code for each line of <lang>_keys.lang (same order as the old editor's table)
const KEYCODES = [0x00, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x1B, 0x1C, 0x1D, 0x1E, 0x1F, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A, 0x2B, 0x2C, 0x2D, 0x2E, 0x2F, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3A, 0x3B, 0x3C, 0x3D, 0x3E, 0x3F, 0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x4B, 0x4C, 0x4D, 0x4E, 0x4F, 0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5A, 0x5B, 0x5C, 0x5D, 0x5E, 0x5F, 0x60, 0x61, 0x62, 0x63, 0x64, 0x67, 0x68, 0x69, 0x6A, 0x6B, 0x6C, 0x6D, 0x6E, 0x6F, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x7B, 0x7C, 0x7D, 0x7E, 0x7F, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x9A, 0x9B, 0x9C, 0xB0, 0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF, 0xC0, 0xC1, 0xC2, 0xC3, 0xC4, 0xC5, 0xC6, 0xC7, 0xC8, 0xC9, 0xCA, 0xCB, 0xCC, 0xCD, 0xCE, 0xCF, 0xD7, 0xE0, 0xE1, 0xE2, 0xE3, 0xE4, 0xE5, 0xE6, 0xE7];
console.assert(KEYCODES.length <= keys_lang.length, "keys_lang has fewer lines than KEYCODES");

// Action types and their lang line; only "keybind" runs on the device, the rest is for the XDeck service (later).
const ACTION_TYPES = { keybind: 84, app: 83, command: 85, sound: 86 };
const PLACEHOLDER = { app: 92, command: 93, sound: 94 };
const NAME_MAX = 20;
const SEND_EVERY_MS = 150;   // shortcut: colour drags write the device NVS ~7x/s; send only on "change" if flash wear shows up

const $ = (id) => document.getElementById(id);

let config = null;     // last "config" message from the device (or the demo config)
let selected = null;   // button being edited (1-8)
const pressed = {};
const savedActions = await actionStore.load();   // { "1": { type, value, keys } }, PC side only
let actions = savedActions;
// Demo: debug the editor without an XDeck. Nothing is sent or saved, leaving it throws all changes away.
let demo = false;
let lastStatus = { connected: false, busy: false };

// ---- static texts ----
$("hint").textContent = lang[91];
$("demo-btn").textContent = lang[99];
$("bg-label").textContent = lang[88];
setColorLabels(lang[102], lang[103], lang[104]);
$("name-label").textContent = lang[20];
$("base-label").textContent = lang[21];
$("fade-label").textContent = lang[22];
$("mode-label").textContent = lang[79];
$("mode-tap").textContent = lang[80];
$("mode-hold").textContent = lang[81];
$("action-label").textContent = lang[82];
$("keys-label").textContent = lang[96];
$("action-browse").textContent = lang[87];
$("action-test").textContent = lang[108];
$("action-note").textContent = lang[95];
$("test-output").setAttribute("aria-label", lang[131]);
$("window-label").textContent = lang[134];
$("panel-close").title = lang[97];
$("panel-close").setAttribute("aria-label", lang[97]);
for (const [type, line] of Object.entries(ACTION_TYPES)) { $("action-type").add(new Option(lang[line], type)); }
const keySelects = [1, 2, 3, 4, 5].map(() => {
    const sel = document.createElement("select");
    KEYCODES.forEach((code, i) => sel.add(new Option(keys_lang[i], code)));
    $("action-keybind").querySelector(".key-selects").append(sel);
    return sel;
});

// ---- 3D model ----
// let the shell's 200 ms fade-in finish and the spinner paint first: reading + parsing the GLB blocks the main thread
await new Promise((r) => setTimeout(r, 300));
const glbFile = fs.readFileSync(path.join(here, "xdeck.glb"));
// FPS of the 3D view; renders only happen on movement, so an idle view correctly shows 0.
let frames = 0;
setInterval(() => { $("fps").textContent = `${frames} FPS`; frames = 0; }, 1000);
const scene = await createDeckScene($("deck"), {
    glb: glbFile.buffer.slice(glbFile.byteOffset, glbFile.byteOffset + glbFile.byteLength),
    onKeyClick: openPanel,
    // mouse press on a key lights it like the device does (fade colour while held)
    onKeyPress: (b, down) => { const c = btnConfig(b); if (c) { scene.setLed(scene.buttonLed(b), down || pressed[b] ? c.fade_color : c.base_color); } },
    onFrame: () => frames++,
});

// The first frame (incl. shader compile) runs in a later animation frame: ResizeObserver -> requestRender -> rAF.
// Three rAFs = that frame has been drawn, so the spinner fades straight into the model instead of a black canvas.
await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
$("stage-loader").classList.add("done");

// ---- device ----
function showStatus() {
    const { connected, busy } = lastStatus;
    $("status").dataset.state = demo ? "ok" : connected ? "ok" : busy ? "error" : "off";
    $("status-text").innerHTML = lang[7] + (demo ? lang[101] : lang[connected ? 11 : busy ? 10 : 9]);
}

function clearDeck() {
    config = null;
    for (let b = 1; b <= 8; b++) { pressed[b] = false; scene.setKeyDown(b, false); scene.setLed(scene.buttonLed(b), null); }
    scene.setBackground(null);
    $("bg-color").disabled = true;
    $("bg-color").title = lang[47];
    closePanel();
}

device.onStatus((status) => {
    lastStatus = status;
    showStatus();
    if (!status.connected && !demo) { clearDeck(); }
});

device.onMessage((msg) => {
    if (demo) { return; }   // the real device's config/events must not mix into the demo
    if (msg.type == "config") { applyConfig(msg); }
    else if (msg.type == "event") { onDeviceEvent(+msg.btn, msg.event == "press"); }
    else if (msg.type == "ack") { showSaveState(msg.ok !== false); }
    else if (msg.type == "error") { showSaveState(false, msg.message); }
});

device.start();

// Router hooks (app/router.mjs). The updater releases the port, so take it back whenever this view shows again.
let shownOnce = false;
export function onShow() { if (shownOnce) { device.start(); } shownOnce = true; }

// ---- demo mode ----
const WHITE = { r: 255, g: 255, b: 255 };
function demoConfig() {
    const msg = { type: "config", base_color: { ...WHITE } };
    for (let b = 1; b <= 8; b++) {
        msg["btn" + b] = { name: "", repeating: false, base_color: { ...WHITE }, fade_color: { ...WHITE },
            keys: { key1: 0, key2: 0, key3: 0, key4: 0, key5: 0 } };
    }
    return msg;
}

$("demo-btn").addEventListener("click", () => {
    clearDeck();   // before switching: an edit committed on close still goes to the side it was made on
    demo = !demo;
    $("demo-btn").textContent = lang[demo ? 100 : 99];
    $("demo-btn").classList.toggle("primary", demo);
    if (demo) {
        actions = {};
        applyConfig(demoConfig());
    } else {
        actions = savedActions;
        device.start();   // if the XDeck is connected, this asks it for its config again
    }
    showStatus();
});

function send(msg) { if (!demo) { device.send(msg); } }
function saveActions() { if (!demo) { actionStore.save(actions); } }

function btnConfig(b) { return config && config["btn" + b]; }

function applyConfig(msg) {
    config = msg;
    for (let b = 1; b <= 8; b++) {
        const c = btnConfig(b);
        if (c) { scene.setLed(scene.buttonLed(b), pressed[b] ? c.fade_color : c.base_color); }
    }
    scene.setBackground(msg.base_color);
    $("bg-color").disabled = false;
    $("bg-color").title = "";
    if (!$("bg-color").open) { $("bg-color").value = toHex(msg.base_color); }
    if (selected) { fillPanel(); }
}

function onDeviceEvent(b, down) {
    const c = btnConfig(b);
    if (!c) { return; }
    pressed[b] = down;
    scene.setKeyDown(b, down);
    scene.setLed(scene.buttonLed(b), down ? c.fade_color : c.base_color);
}

// Throttled send per message kind: live on the device while dragging, without flooding it.
const lastSent = {}, timers = {};
function sendThrottled(key, msg) {
    clearTimeout(timers[key]);
    const wait = SEND_EVERY_MS - (Date.now() - (lastSent[key] || 0));
    const go = () => { lastSent[key] = Date.now(); send(msg); };
    if (wait <= 0) { go(); } else { timers[key] = setTimeout(go, wait); }
}

function updateButton(b, fields) {
    Object.assign(btnConfig(b), fields);
    send({ type: "update-btn" + b, ...fields });
}

// ---- background ----
$("bg-color").addEventListener("input", (e) => {
    if (!config) { return; }
    config.base_color = toRgb(e.target.value);
    scene.setBackground(config.base_color);
    sendThrottled("bg", { type: "set-background", color: config.base_color });
});

// ---- editor panel ----
function openPanel(b) {
    if (!config) { flashHint(lang[47]); return; }
    if (selected == b) { return; }   // already open: the click only plays the dip animation
    selected = b;
    hideTest();
    scene.setSelected(b);
    fillPanel();
    $("panel").classList.add("open");
    $("panel").setAttribute("aria-hidden", "false");
    $("name-input").focus();
}

function closePanel() {
    // commit a field that is still being edited while `selected` is set, and don't leave focus in the hidden panel
    if ($("panel").contains(document.activeElement)) { document.activeElement.blur(); }
    selected = null;
    hideTest();
    scene.setSelected(null);
    $("panel").classList.remove("open");
    $("panel").setAttribute("aria-hidden", "true");
}

function actionOf(b) { return actions[b] || { type: "keybind", value: "" }; }

function fillPanel() {
    const c = btnConfig(selected);
    if (!c) { return closePanel(); }
    const keep = (el) => document.activeElement == el || el.open;   // never overwrite what the user is typing/dragging
    $("panel-title").textContent = c.name ? `${lang[11 + selected]} · ${c.name}` : lang[11 + selected];
    if (!keep($("name-input"))) { $("name-input").value = c.name || ""; }
    $("name-left").textContent = NAME_MAX - $("name-input").value.length;
    if (!keep($("base-color"))) { $("base-color").value = toHex(c.base_color); }
    if (!keep($("fade-color"))) { $("fade-color").value = toHex(c.fade_color); }
    $("mode-tap").setAttribute("aria-pressed", String(!c.repeating));
    $("mode-hold").setAttribute("aria-pressed", String(!!c.repeating));
    const a = actionOf(selected);
    $("action-type").value = a.type;
    const keys = Array.isArray(c.keys) ? c.keys : [1, 2, 3, 4, 5].map((i) => (c.keys || {})["key" + i]);
    keySelects.forEach((sel, i) => { sel.value = String(Number(keys[i]) || 0); });
    if (!keep($("action-value"))) { $("action-value").value = a.value || ""; }
    $("action-value").placeholder = lang[PLACEHOLDER[a.type]] || "";
    $("action-keybind").hidden = a.type != "keybind";
    $("action-path").hidden = a.type == "keybind";
    $("action-browse").hidden = a.type == "command";
    $("window-row").hidden = a.type != "command";
    $("action-window").checked = !!a.window;
}

$("panel-close").addEventListener("click", closePanel);

$("name-input").addEventListener("input", (e) => { $("name-left").textContent = NAME_MAX - e.target.value.length; });
$("name-input").addEventListener("change", (e) => {
    updateButton(selected, { name: e.target.value.trim().slice(0, NAME_MAX) });
    fillPanel();
});
$("name-input").addEventListener("keydown", (e) => { if (e.key == "Enter") { e.target.blur(); } });

for (const field of ["base", "fade"]) {
    const input = $(field + "-color");
    // the model shows a new base colour live; the fade colour only shows while the key is pressed
    input.addEventListener("input", () => {
        const b = selected, rgb = toRgb(input.value);
        btnConfig(b)[field + "_color"] = rgb;
        if (field == "base" && !pressed[b]) { scene.setLed(scene.buttonLed(b), rgb); }
        sendThrottled("btn" + b + field, { type: "update-btn" + b, [field + "_color"]: rgb });
    });
}

$("mode-tap").addEventListener("click", () => { updateButton(selected, { repeating: false }); fillPanel(); });
$("mode-hold").addEventListener("click", () => { updateButton(selected, { repeating: true }); fillPanel(); });

function readKeySelects() {
    return Object.fromEntries(keySelects.map((sel, i) => ["key" + (i + 1), Number(sel.value)]));
}
const NO_KEYS = { key1: 0, key2: 0, key3: 0, key4: 0, key5: 0 };

keySelects.forEach((sel) => sel.addEventListener("change", () => updateButton(selected, { keys: readKeySelects() })));

$("action-type").addEventListener("change", (e) => {
    const b = selected, before = actionOf(b), type = e.target.value;
    // Non-keybind actions: the device must send no keys, it only reports the press. The keybind is remembered on the PC.
    if (before.type == "keybind" && type != "keybind") {
        actions[b] = { type, value: "", keys: readKeySelects() };
        updateButton(b, { keys: NO_KEYS });
    } else if (type == "keybind") {
        updateButton(b, { keys: before.keys || NO_KEYS });
        actions[b] = { type, value: "" };
    } else {
        actions[b] = { ...before, type, value: "" };
    }
    hideTest();
    saveActions();
    fillPanel();
});

$("action-value").addEventListener("change", (e) => {
    actions[selected] = { ...actionOf(selected), value: e.target.value.trim() };
    saveActions();
});

// Command in a visible cmd window or in the background, for the test and for the key itself
$("action-window").addEventListener("change", (e) => {
    actions[selected] = { ...actionOf(selected), window: e.target.checked };
    saveActions();
    hideTest();
});

$("action-browse").addEventListener("click", async () => {
    const b = selected, a = actionOf(b);
    const file = await actionStore.pickFile(a.type);
    if (!file || selected != b) { return; }
    actions[b] = { ...a, value: file };
    saveActions();
    fillPanel();
});

$("action-test").addEventListener("click", async () => {
    if (testStoppable) { actionStore.stop(testRun); return; }   // the result ("stopped") comes back like any other
    // commit a value that is still being typed, then run it once like a key press
    if (document.activeElement == $("action-value")) { $("action-value").blur(); }
    const run = ++testRun, a = actionOf(selected);
    $("test-result").hidden = false;
    $("test-output").value = "";
    $("test-output").placeholder = "";
    const background = a.type == "command" && !a.window;
    $("test-output").hidden = !background;   // the rest has no output to show, only an outcome
    testWindow = a.type == "command" && !!a.window;
    showTestState("running", lang[126]);
    setStoppable(background);
    const started = await actionStore.run(run, a);
    if (!started && run == testRun) { $("test-output").hidden = true; setStoppable(false); showTestState("error", lang[109]); }
});

// ---- test result ----
// Number of the test shown in the panel; messages of older tests (another key, tested again) are dropped.
let testRun = 0;
let testStoppable = false;   // a background command is running: the test button stops it
let testWindow = false;      // the test opened a cmd window

function setStoppable(on) {
    testStoppable = on;
    $("action-test").textContent = lang[on ? 132 : 108];
}

function showTestState(state, text) {
    $("test-state").dataset.state = state;
    $("test-state").textContent = text;
}

// Also ends what the test still runs in the background.
function hideTest() {
    testRun++;
    setStoppable(false);
    actionStore.stop();
    $("test-result").hidden = true;
}

export function onHide() { hideTest(); }   // router hook: another view is shown

// Output is made for a terminal: drop colour and cursor codes and what a progress line (\r) has overwritten.
const CLEAR_SCREEN = /\x1b\[[23]J/;
function plainText(text) {
    return text.replace(/\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\^_])/g, "")
        .replace(/\r+\n/g, "\n").replace(/[^\n]*\r(?=[^\n])/g, "");
}

actionStore.onTest((msg) => {
    if (msg.run !== testRun) { return; }
    const out = $("test-output");
    if (msg.type == "service-action-output") {
        const atEnd = out.scrollTop + out.clientHeight >= out.scrollHeight - 4;   // don't pull away someone who scrolled up
        const parts = msg.text.split(CLEAR_SCREEN);
        if (parts.length > 1) { out.value = ""; }
        out.setRangeText(plainText(parts.at(-1)), out.value.length, out.value.length, "preserve");
        if (atEnd) { out.scrollTop = out.scrollHeight; }
        return;
    }
    out.placeholder = lang[130];
    setStoppable(false);
    if (msg.stopped) { showTestState("stopped", lang[133]); return; }
    if (msg.ok && testWindow) { showTestState("ok", "✓ " + lang[135]); return; }
    const code = Number.isInteger(msg.code) ? ` (${lang[129]} ${msg.code})` : "";
    if (msg.ok) { showTestState("ok", `✓ ${lang[127]}${code}`); }
    else { showTestState("error", `✕ ${lang[128]}${code}${msg.error ? ": " + msg.error : ""}`); }
});

// ---- feedback ----
let saveTimer;
function showSaveState(ok, detail) {
    const el = $("save-state");
    el.textContent = ok ? "✓ " + lang[89] : "✕ " + lang[90] + (detail ? ` (${detail})` : "");
    el.dataset.state = ok ? "ok" : "error";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { el.textContent = ""; }, ok ? 1500 : 5000);
}

let hintTimer;
function flashHint(text) {
    $("hint").textContent = text;
    $("hint").classList.add("warn");
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { $("hint").textContent = lang[91]; $("hint").classList.remove("warn"); }, 2500);
}

// ---- keyboard: 1-8 picks a key (same dip animation), Esc closes the panel ----
document.addEventListener("keydown", (e) => {
    if ($("deck").closest(".view").hidden) { return; }   // view kept alive but not shown
    if (e.key == "Escape") { closePanel(); return; }
    if (e.target.closest("input, select, textarea, xd-color")) { return; }
    if (e.key >= "1" && e.key <= "8") { scene.clickKey(Number(e.key)); }
});


// ---- helpers ----
function toHex(rgb) {
    if (!rgb) { return "#000000"; }
    return "#" + [rgb.r, rgb.g, rgb.b].map((v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).padStart(2, "0")).join("");
}
function toRgb(hex) {
    return { r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16) };
}
