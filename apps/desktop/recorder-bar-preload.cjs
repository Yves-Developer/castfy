// The floating record bar (recorder-bar.html, manual-recording.js): it records
// the screen and passes the video to the main process as it is made.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bar', {
  // When it started, and the size of the capture in pixels.
  started: (epoch, size) => ipcRenderer.send('bar:started', epoch, size),
  paused: (epoch) => ipcRenderer.send('bar:paused', epoch),
  resumed: (epoch) => ipcRenderer.send('bar:resumed', epoch),
  chunk: (buffer) => ipcRenderer.send('bar:chunk', buffer),
  stopped: (epoch) => ipcRenderer.send('bar:stopped', epoch),
  cancel: () => ipcRenderer.send('bar:cancel'),
  failed: (message) => ipcRenderer.send('bar:failed', message),
  onStop: (cb) => ipcRenderer.on('bar:stop', () => cb()),
  // 'countdown' (big, in the middle) or 'pill' (small, at the bottom).
  mode: (mode) => ipcRenderer.send('bar:mode', mode),
  // Throws the take away; resolves once the main process is ready for a new one.
  restart: () => ipcRenderer.invoke('bar:restart'),
  // macOS: the native recorder records instead of this window. Resolves with
  // { ok, epoch } once it has the first frame, or { ok: false, fallback: true }
  // when this window should record after all.
  nativeStart: () => ipcRenderer.invoke('bar:native-start'),
});
