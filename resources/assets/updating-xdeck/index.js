const { ipcRenderer } = require("electron");
const fs              = require("fs");
const path            = require("path");

const assets_path = path.dirname(__dirname);

const main_config_path = path.join(process.env.XDECK_DATA, "config.json");
const main_config = JSON.parse(fs.readFileSync(main_config_path, "utf-8"));

const lang_path = path.join(assets_path, "lang", main_config.lang_name + ".lang");
const lang = fs.readFileSync(lang_path, "utf-8").split(/\r?\n/);

const headline      = document.getElementById("headline-custom");
const text_span     = document.getElementById("text-span");
const update_status = document.getElementById("update-status");
const close_btn     = document.getElementById("close-btn");

headline.innerHTML  = lang[52];
text_span.innerHTML = lang[53];
document.getElementById("close-span").innerHTML = lang[67];

// Status from the updater page, forwarded by main.js. state: "progress" | "success" | "error"
ipcRenderer.on("toDialog_update-status", (event, status) => {
    update_status.textContent = status.text;
    update_status.className = "text status-" + status.state;

    if (status.state != "progress") {
        text_span.style.display = "none";
        headline.innerHTML = status.state == "success" ? lang[65] : lang[66];
        headline.className = status.state == "success" ? "headline-success" : "";
        close_btn.style.display = "inline-block";
    }
});

close_btn.addEventListener("click", () => {
    ipcRenderer.send("toMain_dialog-close");
});
