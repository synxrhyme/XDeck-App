// Shared app shell: fills the brand, the sidebar and [data-icon] elements on every page.
// A page that must clean up before leaving (updater) sets window.navigateTo(url).
(() => {
    const fs = require("fs");
    const path = require("path");

    const assets = path.join(__dirname, "..", "resources", "assets");   // __dirname = the page's folder
    const config = JSON.parse(fs.readFileSync(path.join(assets, "config.json"), "utf-8"));
    const lang = fs.readFileSync(path.join(assets, "lang", config.lang_name + ".lang"), "utf-8").split(/\r?\n/);

    // Lucide icons (MIT), 24x24 stroke paths
    const ICONS = {
        keys: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h.01M11 9h.01M15 9h.01M7 13h.01M11 13h.01M15 13h.01M8 17h8"/>',
        download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
        settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
        info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
        power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
        chevron: '<path d="m9 18 6-6-6-6"/>',
        x: '<path d="M18 6 6 18M6 6l12 12"/>',
    };
    const icon = (name) =>
        `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

    const NAV = [
        { page: "config-site", icon: "keys", text: lang[3] },
        { page: "xdeck-updater", icon: "download", text: lang[48] },
        { page: "settings-site", icon: "settings", text: lang[2] },
        { page: "copyright-site", icon: "info", text: lang[4], bottom: true },
    ];

    const current = path.basename(path.dirname(decodeURIComponent(location.pathname)));

    function go(event, url) {
        if (typeof window.navigateTo === "function") {
            event.preventDefault();
            window.navigateTo(url);
        }
    }

    const brand = document.getElementById("brand");
    if (brand) {
        brand.outerHTML = '<a class="brand" id="brand" href="../main-menu/index.html"><span class="brand-mark">X</span>XDeck</a>';
    }

    const sidebar = document.getElementById("sidebar");
    if (sidebar) {
        sidebar.setAttribute("aria-label", lang[1]);
        sidebar.innerHTML = NAV.map((n) =>
            (n.bottom ? '<span class="spacer"></span>' : "") +
            `<a href="../${n.page}/index.html"${n.page === current ? ' aria-current="page"' : ""}>${icon(n.icon)}<span>${n.text}</span></a>`
        ).join("") +
            `<button type="button" class="quit" id="sidebar-quit">${icon("power")}<span>${lang[5]}</span></button>`;

        document.getElementById("sidebar-quit").addEventListener("click", () => {
            if (typeof window.canLeave === "function" && !window.canLeave()) return;   // updater: never quit mid-flash
            require("electron").ipcRenderer.send("toMain_manualClose");
        });
    }

    for (const link of document.querySelectorAll(".sidebar a, a.brand")) {
        link.draggable = false;
        link.addEventListener("click", (e) => go(e, link.getAttribute("href")));
    }

    for (const el of document.querySelectorAll("[data-icon]")) {
        el.insertAdjacentHTML(el.dataset.iconEnd ? "beforeend" : "afterbegin", icon(el.dataset.icon));
    }
})();
