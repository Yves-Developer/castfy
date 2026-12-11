// The screen picker (recorder-picker.html, manual-recording.js): an overlay on
// each display, to choose the one to record.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('picker', {
  pick: (sourceId) => ipcRenderer.send('picker:pick', sourceId),
  cancel: () => ipcRenderer.send('picker:cancel'),
});
