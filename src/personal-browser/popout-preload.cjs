const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('weftmateBrowserPopout', {
  state: () => ipcRenderer.invoke('wm:browser-popout:state'),
  command: (action, payload) => ipcRenderer.invoke('wm:browser-popout:command', action, payload),
  setChromeHeight: (height) => ipcRenderer.send('wm:browser-popout:chrome-height', height),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('wm:browser-popout:state', listener);
    return () => ipcRenderer.removeListener('wm:browser-popout:state', listener);
  },
});
