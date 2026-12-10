const { SerialPort }  = require('serialport');
const fs              = require('fs');
const path            = require("path");
const { ipcRenderer } = require("electron");
const { execSync }    = require('child_process');

const assets_path = path.join(path.dirname(__dirname), "resources", "assets");

const main_config_path = path.join(assets_path, "config.json");
const main_config = JSON.parse(fs.readFileSync(main_config_path, "utf-8"));

const lang_path = path.join(assets_path, "lang", main_config.lang_name + ".lang");
const lang = fs.readFileSync(lang_path, "utf-8").split(/\r?\n/);

const esptool_path = path.join(assets_path, "esptool.exe");
const serialNumber = main_config.serialNumber;

const headline = document.getElementById("headline");
const status_log = document.getElementById("status");
const pre_version = document.getElementById("pre-version");
const version_log = document.getElementById("version");
const pre_newest_version = document.getElementById("pre-newest-version");
const newest_version_log = document.getElementById("newest-version");
const update_check_span = document.getElementById("update-check-span");
const pre_connection_status_log = document.getElementById("pre-connection-status");
const connection_status_log = document.getElementById("connection-status");
const back_span = document.getElementById("back-span");

document.title = lang[0];
headline.innerHTML = lang[48];
pre_version.innerHTML = lang[49];
version_log.innerHTML = lang[50];
pre_newest_version.innerHTML = lang[54];
newest_version_log.innerHTML = lang[50];
update_check_span.innerHTML = lang[51];
back_span.innerHTML = lang[6];

let ws;
let checking_for_updates;
let scanning_active = true;

ipcRenderer.on("toRenderer_disconnect", disconnectXDeck);

document.getElementById("check-for-updates").addEventListener("click", () => {
    if (!checking_for_updates) {
        checkForUpdates();
    }
});

document.getElementById("back-btn").addEventListener("click", returnToMainMenu);

let serialPort;
let port_id;

let currently_connected = false;
let first_time_error = true;

let xdeck_version = main_config.xdeck_version;
let newest_version;

function connectXDeck() {
    serialPort = new SerialPort({
        path: port_id,
        baudRate: 115200
    });

    serialPort.on('open', (event) => {
        setStatusConnected();
        console.log("opeed on port: " + port_id);
        ipcRenderer.send("toMain_connected");

        setTimeout(() => {
            let request = {
                type: "get-version"
            }

            serialPort.write(JSON.stringify(request) + "\n");
            console.log("asked for version");
        }, 750);

        currently_connected = true
        first_time_error = true
    });

    serialPort.on('data', (event) => {
        console.log("got data");
        let raw_data = Buffer.from(event).toString();

        try {
            let data = JSON.parse(raw_data);

            if (data.header == "version_update") {
                xdeck_version = data.version;
                version_log.innerHTML = xdeck_version;
            }
        }
        catch (error) {
            console.warn(error);
        }
    });

    serialPort.on('close', (event) => {
        setStatusNotConnected();
        ipcRenderer.send("toMain_disconnected");
        currently_connected = false;
    });

    serialPort.on('error', function (error) {
        let error_split = error.toString().split(":");
        let _error = error_split[2];
    
        if (_error == " Access denied" && first_time_error) {
            setStatusError();
            first_time_error = false;
        }

        if (serialPort.isOpen) {
            port.close();
        }
    });
}

function setStatusConnected() {
    status_log.innerHTML = "";
    status_log.style.color = "rgb(50, 205, 50)";
    status_log.innerHTML = lang[11];
}

function setStatusError() {
    status_log.innerHTML = "";
    status_log.style.color = "rgb(255, 90, 0)";
    status_log.innerHTML = lang[10];
}

function setStatusNotConnected() {
    status_log.innerHTML = ""
    status_log.style.color = "rgb(255, 230, 0)"
    status_log.innerHTML = lang[9]
}

async function check_ports() {
    SerialPort.list().then(function(ports) {
        ports.forEach(function(port) {
            if (port.serialNumber == serialNumber) {
                port_id = port.path;
                
                if (!currently_connected && scanning_active) {
                    connectXDeck();
                }
            }
        });
    });
}

function disconnectXDeck() {
    if (serialPort && serialPort.isOpen) {
        scanning_active = false;
        serialPort.close();
    }

}

function returnToMainMenu() {
    disconnectXDeck();

    if (ws) {
        if (ws.readyState == WebSocket.CLOSED) {
            ws.close();
        }
    }

    setTimeout(() => {
        window.location.href = "../main-menu/index.html";
    }, 50);
}

function checkForUpdates() {
    checking_for_updates = true;

    pre_connection_status_log.innerHTML = lang[56];

    connection_status_log.innerHTML = "";
    connection_status_log.style.color = "rgb(40, 230, 255)";
    connection_status_log.innerHTML = lang[57];

    update_check_span.innerHTML = "";
    update_check_span.style.color = "lightblue";
    update_check_span.innerHTML = lang[55];

    let x = 0;
    let loading_interval = setInterval(() => {
        if (x > 3) {
            update_check_span.innerHTML = lang[51];
        }
        else {
            x = 0;
            update_check_span.insertAdjacentHTML("beforeend", ".");
        }

        x += 1;
    }, 500);

    let connect_timeout = setTimeout(() => {
        checking_for_updates = false;
        clearInterval(loading_interval);
        update_check_span.innerHTML = lang[51];
        return;
    }, 10000);

    ws = new WebSocket("ws://schmotzgisserver.ddns.net:3000");

    ws.addEventListener("open", () => {
        update_check_span.innerHTML = lang[51];

        connection_status_log.innerHTML = "";
        connection_status_log.style.color = "rgb(50, 205, 50)";
        connection_status_log.innerHTML = lang[58];

        clearTimeout(connect_timeout);
        clearInterval(loading_interval);

        setTimeout(() => {
            let message = {
                type: "get_version"
            }
            
            ws.send(JSON.stringify(message));
        }, 500);
    });

    ws.addEventListener("message", (event) => {
        try {
            let data = JSON.parse((event.data).toString());

            if (data.type == "version_update") {
                newest_version = data.body.version;
                newest_version_log.innerHTML = newest_version;

                ipcRenderer.send("toMain_dialog-set-last-xdeck-version", { data: newest_version });
                console.info("Got an update: " + newest_version);

                if (newest_version != xdeck_version && currently_connected) {
                    ipcRenderer.send("toMain_dialog-updating-xdeck");

                    let request = {
                        type: "get_update",
                        version: newest_version,
                    }
                    
                    ws.send(JSON.stringify(request));

                    console.info("Sent Update Request: " + newest_version);
                }
                else {
                    checking_for_updates = false;
                    return ws.close();
                }
            }
            else if (data.type == "update") {
                let update_version = data.version;
                console.log("received the update: " + update_version);

                const update_buffer = Buffer.from(data.data, 'base64');
                let update_path = path.join(assets_path, "temp", data.version + ".bin");
                fs.writeFileSync(update_path, update_buffer);

                console.log("wrote update to: " + update_path);

                if(!currently_connected) {
                    return;
                }

                let command_object = {
                    type: "enter-download-mode"
                }

                let command = JSON.stringify(command_object) + "\n";

                serialPort.write(command);
                console.log("sent download mode command");

                disconnectXDeck();

                /*
                setTimeout(() => {                    
                    execSync(`${esptool_path} --port ${port_id} --chip esp32-s3 --baud 921600 --after hard_reset write_flash -z --flash_mode keep --flash_freq keep --flash_size keep 0x0 ${update_path}`, {stdio: 'inherit'});
                    console.log("flashed update");

                    scanning_active = true;
                }, 1000);
                */
                
                xdeck_version = update_version;
                version_log.innerHTML = update_version;
                main_config.xdeck_version = update_version;
                fs.writeFileSync(path.join(assets_path, "config.json"), JSON.stringify(main_config));

                //fs.unlinkSync(update_path);
                
                return ipcRenderer.send("toMain_dialog-close");
            }
        }
        catch (error) {
            console.warn(error);
        }
    });

    ws.addEventListener("error", (error) => {
        console.log(error);

        connection_status_log.innerHTML = "";
        connection_status_log.style.color = "rgb(255, 90, 0)";
        connection_status_log.innerHTML = lang[59];

        update_check_span.innerHTML = "";
        update_check_span.style.color = "";
        update_check_span.innerHTML = lang[51];

        clearTimeout(connect_timeout);
        clearInterval(loading_interval);

        update_check_span.innerHTML = lang[51];
        checking_for_updates = false;
        return;
    });
}

function main() {
    ipcRenderer.on("toRenderer_xdeck-firmware-version", (event, data) => {
        let version = data.data;

        if (version) {
            newest_version_log.innerHTML = version;
        }
    });
    
    setTimeout(() => {
        ipcRenderer.send("toMain_dialog-get-last-xdeck-version");
    }, 100);

    setStatusNotConnected();

    setInterval(check_ports, 50);
}

window.onload = main();