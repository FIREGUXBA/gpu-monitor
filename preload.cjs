const { contextBridge, ipcRenderer } = require('electron');

// 渲染层只暴露窗口与设置相关的最小能力，其余平台差异由 URL 上的 ?shell= 参数决定。
contextBridge.exposeInMainWorld('desktop', {
  titleBarColor: (color, symbolColor) => ipcRenderer.send('shell:titlebar', { color, symbolColor }),
  appInfo: () => ipcRenderer.invoke('app:info'),
  setPref: (key, value) => ipcRenderer.invoke('app:set-pref', { key, value }),
  setAutoStart: (enabled) => ipcRenderer.invoke('app:set-login', enabled),
  checkForUpdates: () => ipcRenderer.invoke('app:check-updates'),
  onOpenSettings: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('shell:open-settings', listener);
    return () => ipcRenderer.removeListener('shell:open-settings', listener);
  },
});
