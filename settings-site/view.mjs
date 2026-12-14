const { ipcRenderer } = window.require('electron');
const fs              = window.require("fs");
const path            = window.require("path");
const { fileURLToPath } = window.require("url");

const assets_path = path.join(fileURLToPath(new URL(".", import.meta.url)), "..", "resources", "assets");

const main_config_path = path.join(process.env.XDECK_DATA, "config.json");
const main_config = JSON.parse(fs.readFileSync(main_config_path, "utf-8"));

const lang_path = path.join(assets_path, "lang", main_config.lang_name + ".lang");
const lang = fs.readFileSync(lang_path, "utf-8").split(/\r?\n/);


const always_on_top_checkbox = document.getElementById("checkbox-always-on-top");
const always_on_top_checkbox_span = document.getElementById("toggle-span");

const lang_select = document.getElementById("lang-select");
const lang_select_span = document.getElementById("lang-select-span");

const ui_scale_select = document.getElementById("ui-scale-select");


always_on_top_checkbox_span.innerHTML = lang[27];
lang_select_span.innerHTML = lang[28];
document.getElementById("ui-scale-span").innerHTML = lang[98];


document.getElementById("checkbox-always-on-top").addEventListener("click", () => {
    if (always_on_top_checkbox.checked) {
        ipcRenderer.send("toMain_alwaysOnTop");
    }
    else {
        ipcRenderer.send("toMain_notAlwaysOnTop");
    }

    if (main_config.always_on_top != always_on_top_checkbox.checked) {
        main_config.always_on_top = always_on_top_checkbox.checked;

        fs.writeFileSync(main_config_path, JSON.stringify(main_config));
    }
});

lang_select.addEventListener("change", () => {
    let selected_lang_name = lang_select.value;

    if (main_config.lang_name != selected_lang_name) {
        main_config.lang_name = selected_lang_name;

        fs.writeFileSync(main_config_path, JSON.stringify(main_config));
        location.reload();   // the whole shell re-reads the language; the router returns to this view (#settings-site)
    }
});

ui_scale_select.addEventListener("change", () => {
    main_config.ui_scale = Number(ui_scale_select.value);
    fs.writeFileSync(main_config_path, JSON.stringify(main_config));
    ipcRenderer.send("toMain_uiScale", main_config.ui_scale);
});


function updateElements() {
    if (main_config.always_on_top) {
        always_on_top_checkbox.checked = true;
    }
    else {
        always_on_top_checkbox.checked = false;
    }

    lang_select.value = main_config.lang_name;
    ui_scale_select.value = String(main_config.ui_scale ?? 1.25);
}

updateElements();