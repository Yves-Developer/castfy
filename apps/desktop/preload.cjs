const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('castfy', {
  // library
  list: () => ipcRenderer.invoke('library:list'),
  get: (id) => ipcRenderer.invoke('library:get', id),
  runs: () => ipcRenderer.invoke('runs:list'),

  // projects
  projects: () => ipcRenderer.invoke('projects:list'),
  project: (id) => ipcRenderer.invoke('projects:get', id),
  createProject: (title) => ipcRenderer.invoke('projects:create', title),
  renameProject: (id, title) => ipcRenderer.invoke('projects:rename', id, title),
  removeProject: (id) => ipcRenderer.invoke('projects:remove', id),
  saveEditor: (id, editor) => ipcRenderer.invoke('projects:saveEditor', id, editor),
  saveCuts: (id, cuts) => ipcRenderer.invoke('projects:saveCuts', id, cuts),
  saveZoomOff: (sessionId, offMs) => ipcRenderer.invoke('media:saveZoomOff', sessionId, offMs),
  addZoom: (sessionId, atMs) => ipcRenderer.invoke('media:addZoom', sessionId, atMs),
  recut: (sessionId, cuts) => ipcRenderer.invoke('export:recut', sessionId, cuts),
  ensureSource: (sessionId) => ipcRenderer.invoke('media:ensureSource', sessionId),

  // updates (updater.js)
  updateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: on('update:state'),

  // export
  render: (sessionId, spec) => ipcRenderer.invoke('export:render', sessionId, spec),
  saveExport: (sessionId, title) => ipcRenderer.invoke('export:saveAs', sessionId, title),
  onExportProgress: on('export:progress'),
  reveal: (dir) => ipcRenderer.invoke('library:reveal', dir),
  onChange: on('library:changed'),

  // connect
  detect: () => ipcRenderer.invoke('clients:detect'),
  connect: (id) => ipcRenderer.invoke('clients:connect', id),
  disconnect: (id) => ipcRenderer.invoke('clients:disconnect', id),
  openExternal: (url) => ipcRenderer.invoke('shell:open', url),
  agents: () => ipcRenderer.invoke('agents:list'),
  selectAgent: (id) => ipcRenderer.invoke('agents:select', id),
  agentModels: (id) => ipcRenderer.invoke('agents:models', id),
  settings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  // support
  appInfo: () => ipcRenderer.invoke('app:info'),
  report: (sessionId) => ipcRenderer.invoke('support:report', sessionId),

  // account
  account: () => ipcRenderer.invoke('account:get'),
  signIn: () => ipcRenderer.invoke('account:signIn'),
  reopenSignIn: () => ipcRenderer.invoke('account:reopenBrowser'),
  cancelSignIn: () => ipcRenderer.invoke('account:cancelSignIn'),
  signOut: () => ipcRenderer.invoke('account:signOut'),
  sessions: () => ipcRenderer.invoke('account:sessions'),
  revokeSession: (id) => ipcRenderer.invoke('account:revokeSession', id),
  plan: () => ipcRenderer.invoke('billing:plan'),
  checkout: (slug) => ipcRenderer.invoke('billing:checkout', slug),
  redeemBetaCode: (code) => ipcRenderer.invoke('billing:redeemBetaCode', code),
  billingPortal: () => ipcRenderer.invoke('billing:portal'),
  onAccountChange: on('account:changed'),
  onSignInProgress: on('account:signInProgress'),

  // recorder setup
  browserStatus: () => ipcRenderer.invoke('setup:browsers'),
  installBrowsers: () => ipcRenderer.invoke('setup:installBrowsers'),
  onSetupProgress: on('setup:progress'),

  // new demo
  compose: (input) => ipcRenderer.invoke('demo:compose', input),
  copyPrompt: (input) => ipcRenderer.invoke('demo:copy', input),
  run: (input) => ipcRenderer.invoke('demo:run', input),
  login: (agentId) => ipcRenderer.invoke('agent:login', agentId),
  signedIn: (agentId) => ipcRenderer.invoke('agent:signedIn', agentId),
  cancel: () => ipcRenderer.invoke('demo:cancel'),
  answerInput: (sessionId, id, value) => ipcRenderer.invoke('demo:answer', sessionId, id, value),
  onLog: on('demo:log'),
  onDone: on('demo:done'),
  onProgress: on('demo:progress'),
  // the agent's own messages and tool calls (agent-events.js)
  onAgent: on('demo:agent'),
  agentLog: (sessionId) => ipcRenderer.invoke('demo:agentLog', sessionId),

  // recording your own screen (manual-recording.js)
  manualPick: (input) => ipcRenderer.invoke('manual:pick', input),
  manualStop: () => ipcRenderer.invoke('manual:stop'),
  onManualState: on('manual:state'),

  // the recording browser, live in the studio
  onRecordingState: on('recording:state'),
  recordingInput: (event) => ipcRenderer.send('recording:input', event),
});
