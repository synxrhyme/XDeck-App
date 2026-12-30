// Router of the app shell: each view is loaded once (HTML fragment + CSS + module) and then only shown or hidden,
// so topbar, sidebar and the 3D scene survive page changes.
//
// A view lives in <page>/view.html + <page>/view.mjs (+ optional style.css). view.mjs may export
//   onShow()  – called every time the view becomes visible
//   onHide()  – called before it is hidden; returning false keeps the view (updater during a flash)
// Elements with [data-topbar] in view.html are moved into the topbar and shown only with their view.
import { icon, applyIcons } from "../resources/assets/icons.mjs";

const fs = window.require("fs");
const path = window.require("path");
const { fileURLToPath } = window.require("url");
const { ipcRenderer } = window.require("electron");

const root = path.join(fileURLToPath(new URL(".", import.meta.url)), "..");
const config = JSON.parse(fs.readFileSync(path.join(process.env.XDECK_DATA, "config.json"), "utf-8"));
const lang = fs.readFileSync(path.join(root, "resources", "assets", "lang", config.lang_name + ".lang"), "utf-8").split(/\r?\n/);

const PAGES = [
    { page: "config-site", icon: "keys", title: lang[3] },
    { page: "xdeck-updater", icon: "download", title: lang[48] },
    { page: "status-site", icon: "activity", title: lang[110] },
    { page: "settings-site", icon: "settings", title: lang[2] },
    { page: "copyright-site", icon: "info", title: lang[4], bottom: true },
];

const $ = (id) => document.getElementById(id);
const views = {};        // page -> { section, topbar: [elements], module }
let current = null;

document.title = lang[0];

// ---- sidebar ----
$("sidebar").setAttribute("aria-label", lang[1]);
$("sidebar").innerHTML =
    PAGES.map((p) => (p.bottom ? '<span class="spacer"></span>' : "") +
        `<a href="#${p.page}" data-page="${p.page}" draggable="false">${icon(p.icon)}<span>${p.title}</span></a>`).join("") +
    `<button type="button" class="quit" id="sidebar-quit">${icon("power")}<span>${lang[5]}</span></button>`;

$("sidebar").addEventListener("click", (e) => {
    const link = e.target.closest("a[data-page]");
    if (link) { e.preventDefault(); show(link.dataset.page); }
});

$("sidebar-quit").addEventListener("click", async () => {
    if (current && (await views[current].module?.onHide?.()) === false) { return; }   // updater: never quit mid-flash
    ipcRenderer.send("toMain_manualClose");
});

// Leaving the shell (brand -> main menu) is a full page change: the current view must agree first.
document.querySelector(".brand").addEventListener("click", async (e) => {
    e.preventDefault();
    if (current && (await views[current].module?.onHide?.()) === false) { return; }
    location.href = e.currentTarget.getAttribute("href");
});

// Ctrl+A selects the whole text of the focused text field, in every view.
document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.key.toLowerCase() != "a") { return; }   // Ctrl+Alt is AltGr
    if (!e.target.matches('textarea, input[type="text"]')) { return; }
    e.preventDefault();
    e.target.select();
});

// ---- views ----
function load(page) {
    const dir = path.join(root, page);
    if (fs.existsSync(path.join(dir, "style.css"))) {
        document.head.insertAdjacentHTML("beforeend", `<link rel="stylesheet" href="../${page}/style.css" />`);
    }
    const section = document.createElement("section");
    section.className = "view";
    section.dataset.page = page;
    section.hidden = true;
    section.innerHTML = fs.readFileSync(path.join(dir, "view.html"), "utf-8");
    applyIcons(section);
    $("views").append(section);

    const topbar = [...section.querySelectorAll("[data-topbar]")];
    for (const el of topbar) { el.hidden = true; $("topbar").append(el); }

    views[page] = { section, topbar, module: null };   // module is imported by show(), after the section is visible
    return views[page];
}

let switching = false;
async function show(page) {
    if (!PAGES.some((p) => p.page == page)) { page = PAGES[0].page; }
    if (page == current || switching) { return; }
    switching = true;
    try {
        if (current && (await views[current].module?.onHide?.()) === false) { return; }
        const fresh = !views[page];
        const view = views[page] || load(page);

        if (current) {
            views[current].section.hidden = true;
            views[current].topbar.forEach((el) => (el.hidden = true));
        }
        view.section.hidden = false;
        view.topbar.forEach((el) => (el.hidden = false));
        current = page;

        $("page-title").textContent = PAGES.find((p) => p.page == page).title;
        for (const a of $("sidebar").querySelectorAll("a")) {
            if (a.dataset.page == page) { a.setAttribute("aria-current", "page"); } else { a.removeAttribute("aria-current"); }
        }
        history.replaceState(null, "", "#" + page);   // a reload (language change) comes back here
        // import after showing: the view's own setup may take a while (3D model) and shows its own spinner meanwhile
        if (fresh) { view.module = await import(`../${page}/view.mjs`); }
        view.module.onShow?.();
    } finally {
        switching = false;
    }
}

show(location.hash.slice(1));
