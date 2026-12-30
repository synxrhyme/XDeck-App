// The only way pages talk to the XDeck. What sits behind the IPC (serial today, service pipe later) is main's business.
const { ipcRenderer } = window.require("electron");

export const device = {
    start: () => ipcRenderer.send("toMain_device-start"),
    release: () => ipcRenderer.send("toMain_device-stop"),   // firmware updater: service frees the COM port for esptool
    send: (msg) => ipcRenderer.send("toMain_device-send", msg),
    listPorts: () => ipcRenderer.invoke("toMain_list-ports"),   // [{ path, vid, pid }] from the service
    onStatus: (cb) => ipcRenderer.on("toRenderer_device-status", (event, status) => cb(status)),
    onMessage: (cb) => ipcRenderer.on("toRenderer_device-msg", (event, msg) => cb(msg)),
};

// Status page: XDeck service (Rust) and its connections.
export const service = {
    state: () => ipcRenderer.invoke("toMain_service-state"),   // { running, pipe, service, device }
    start: () => ipcRenderer.send("toMain_service-start"),
    onChange: (cb) => ipcRenderer.on("toRenderer_device-service", (event, state) => cb(state)),
};

export const actions = {
    load: () => ipcRenderer.invoke("toMain_actions-get"),
    save: (all) => ipcRenderer.invoke("toMain_actions-set", all),
    pickFile: (kind) => ipcRenderer.invoke("toMain_pick-file", kind),
    // test: runs it once in the XDeck service; onTest gets its output and result, marked with the same `run`
    run: (run, action) => ipcRenderer.invoke("toMain_actions-run", run, action),
    stop: (run) => ipcRenderer.send("toMain_actions-stop", run),   // one test command; without `run`: done testing
    onTest: (cb) => ipcRenderer.on("toRenderer_device-action", (event, msg) => cb(msg)),
};
