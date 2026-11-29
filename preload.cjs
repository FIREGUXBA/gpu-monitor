const { contextBridge, ipcRenderer } = require('electron');

// 渲染层只需要一个能力：Windows 自定义标题栏换主题时同步系统按钮的颜色。
// 其余平台/外壳差异都由 URL 上的 ?shell= 参数决定，不额外暴露 Node 能力。
contextBridge.exposeInMainWorld('desktop', {
  titleBarColor: (color, symbolColor) => ipcRenderer.send('shell:titlebar', { color, symbolColor }),
});
