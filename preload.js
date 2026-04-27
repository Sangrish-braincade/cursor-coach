const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("coach", {
  sendAudio: (samples, sampleRate) =>
    ipcRenderer.invoke("audio-samples", { samples, sampleRate }),
  setMousePassthrough: (passthrough) => ipcRenderer.send("set-mouse-passthrough", passthrough),
  getCursorPos: () => ipcRenderer.invoke("get-cursor-pos"),
  onToggleRecording: (cb) => ipcRenderer.on("toggle-recording", (_e, payload) => cb(payload)),
  onStatus: (cb) => ipcRenderer.on("status", (_e, payload) => cb(payload)),
  onGuidance: (cb) => ipcRenderer.on("guidance", (_e, payload) => cb(payload)),
});

contextBridge.exposeInMainWorld("settings", {
  get: () => ipcRenderer.invoke("settings:get"),
  save: (payload) => ipcRenderer.invoke("settings:save", payload),
});
