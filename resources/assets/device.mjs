// The only way pages talk to the XDeck. What sits behind the IPC (serial today, service pipe later) is main's business.
const { ipcRenderer } = window.require("electron");

export const device = {
    start: () => ipcRenderer.send("toMain_device-start"),
    send: (msg) => ipcRenderer.send("toMain_device-send", msg),
    onStatus: (cb) => ipcRenderer.on("toRenderer_device-status", (event, status) => cb(status)),
    onMessage: (cb) => ipcRenderer.on("toRenderer_device-msg", (event, msg) => cb(msg)),
};

export const actions = {
    load: () => ipcRenderer.invoke("toMain_actions-get"),
    save: (all) => ipcRenderer.invoke("toMain_actions-set", all),
    pickFile: (kind) => ipcRenderer.invoke("toMain_pick-file", kind),
    run: (btn, action) => ipcRenderer.invoke("toMain_actions-run", btn, action),   // test: runs it once in the XDeck service
};
