import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, protocol, screen, session, shell, Tray } from 'electron';
import { migrateSourceData } from './migrate.mjs';
import { startWindowsUpdater } from './windows-updater.mjs';
import { createShutdown } from './desktop-lifecycle.mjs';

const mac = process.platform === 'darwin';
const win = process.platform === 'win32';
const dataDir = resolve(process.env.GPU_MONITOR_DATA_DIR || join(
  process.platform === 'win32' ? process.env.LOCALAPPDATA || app.getPath('appData') : app.getPath('appData'),
  'GPU Monitor',
));
const origin = 'gpu-monitor://panel';
app.setName('GPU Monitor');

const WINDOW_STATE = join(dataDir, 'window-state.json');
const PREFS_FILE = join(dataDir, 'prefs.json');
const DEFAULT_PREFS = { autoCheckUpdates: true, closeToTray: true };
const DEFAULT_BOUNDS = { width: 900, height: 600 };
const TITLEBAR_HEIGHT = 32;

// 记住窗口位置与大小；换显示器后旧坐标会落在屏幕外，此时只恢复尺寸
function readWindowState() {
  try {
    const saved = JSON.parse(readFileSync(WINDOW_STATE, 'utf8'));
    if (![saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) return DEFAULT_BOUNDS;
    const visible = screen.getAllDisplays().some(({ workArea: area }) =>
      saved.x < area.x + area.width && saved.x + saved.width > area.x
      && saved.y < area.y + area.height && saved.y + saved.height > area.y);
    return visible
      ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
      : { width: saved.width, height: saved.height };
  } catch {
    return DEFAULT_BOUNDS;
  }
}

function saveWindowState(target) {
  if (!target || target.isMinimized() || target.isFullScreen()) return;
  try {
    writeFileSync(WINDOW_STATE, JSON.stringify(target.getNormalBounds()));
  } catch (error) {
    console.error('GPU Monitor 保存窗口位置失败:', error);
  }
}

function readPrefs() {
  try {
    const saved = JSON.parse(readFileSync(PREFS_FILE, 'utf8'));
    return {
      autoCheckUpdates: saved?.autoCheckUpdates !== false,
      closeToTray: saved?.closeToTray !== false,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

const prefs = readPrefs();

function savePrefs(next) {
  Object.assign(prefs, next);
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2) + '\n', { mode: 0o600 });
  } catch (error) {
    console.error('GPU Monitor 保存偏好失败:', error);
  }
}

function startUpdater(autoCheck) {
  if (!mac || !app.isPackaged) return;
  const addon = join(process.resourcesPath, '..', 'Frameworks', 'mac-updater.node');
  if (!existsSync(addon)) return;
  try {
    const updater = createRequire(import.meta.url)(addon);
    updater.start(autoCheck);
    return () => {
      app.focus({ steal: true });
      updater.checkForUpdates();
    };
  } catch (error) {
    console.error('GPU Monitor 更新器启动失败:', error);
  }
}

protocol.registerSchemesAsPrivileged([{
  scheme: 'gpu-monitor',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

function trayImage() {
  const size = 32;
  const bitmap = Buffer.alloc(size * size * 4);
  for (let y = 4; y < 28; y++) {
    for (let x = 4; x < 28; x++) {
      const body = x >= 8 && x < 24 && y >= 8 && y < 24;
      const center = x >= 12 && x < 20 && y >= 12 && y < 20;
      const pins = [10, 11, 15, 16, 20, 21];
      if ((body && !center) || (!body && (pins.includes(x) || pins.includes(y)))) {
        bitmap.writeUInt32LE(mac ? 0xff000000 : 0xff4a8ad6, (y * size + x) * 4);
      }
    }
  }
  const icon = nativeImage.createFromBitmap(bitmap, { width: size, height: size, scaleFactor: 2 });
  icon.setTemplateImage(mac);
  return icon;
}

mkdirSync(join(dataDir, 'Chromium'), { recursive: true });
app.setPath('userData', join(dataDir, 'Chromium'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let window;
  let loaded = false;
  let tray;
  let stopMonitor;
  let checkForUpdates;
  let startup;
  const shutdown = createShutdown({
    startup: () => startup,
    stop: () => stopMonitor?.(),
    cleanup: () => tray?.destroy(),
    quit: () => app.quit(),
  });
  const finishQuit = (action) => shutdown.run(action);

  function showPanel() {
    if (!loaded || shutdown.started) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  app.on('second-instance', showPanel);
  app.on('activate', showPanel);
  app.on('window-all-closed', () => {
    if (!prefs.closeToTray) app.quit();
  });
  app.on('before-quit', (event) => {
    if (shutdown.done) return;
    event.preventDefault();
    finishQuit(() => app.quit());
  });

  startup = (async () => {
    await app.whenReady();
    // 登录项启动时只驻留托盘：Windows 由 --hidden 参数标记，macOS 由系统记录这次是登录启动
    const startHidden = process.argv.includes('--hidden')
      || (mac && app.getLoginItemSettings().wasOpenedAtLogin);
    const appIcon = join(app.getAppPath(), 'public', 'gpu-monitor.png');
    if (mac && !app.isPackaged) {
      const updateDockIcon = () => {
        const appearance = nativeTheme.shouldUseDarkColors ? 'Dark' : 'Default';
        app.dock.setIcon(join(app.getAppPath(), 'packaging', 'icons', `mac-${appearance}.png`));
      };
      updateDockIcon();
      nativeTheme.on('updated', updateDockIcon);
    }
    await migrateSourceData(app.isPackaged ? null : join(app.getAppPath(), 'data'), dataDir);
    process.env.GPU_MONITOR_DATA_DIR = dataDir;
    const monitor = await import('./server.mjs');
    stopMonitor = monitor.stopMonitor;
    await monitor.startMonitor();
    if (shutdown.started) return;

    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    protocol.handle('gpu-monitor', async (request) => {
      const url = new URL(request.url);
      if (url.host !== 'panel' || url.username || url.password) return new Response(null, { status: 403 });
      const response = await monitor.handleRequest(request);
      response.headers.set('content-security-policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'");
      return response;
    });

    window = new BrowserWindow({
      title: 'GPU Monitor',
      icon: appIcon,
      ...DEFAULT_BOUNDS,
      ...readWindowState(),
      minWidth: 900,
      minHeight: 480,
      show: false,
      // 只有外壳随平台分叉：mac 用内嵌交通灯，Windows 用系统绘制的覆盖层按钮
      ...(mac
        ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 10 } }
        : win
          ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#171719', symbolColor: '#b4b4b4', height: TITLEBAR_HEIGHT } }
          : {}),
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        preload: join(app.getAppPath(), 'preload.cjs'),
      },
    });
    ipcMain.on('shell:titlebar', (event, colors) => {
      if (!win || event.sender !== window.webContents || !colors) return;
      const hex = (value, fallback) => (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback);
      window.setTitleBarOverlay({
        color: hex(colors.color, '#171719'),
        symbolColor: hex(colors.symbolColor, '#b4b4b4'),
        height: TITLEBAR_HEIGHT,
      });
    });

    const fromPanel = (event) => event.sender === window.webContents;
    const loginSettings = () => {
      try {
        return app.getLoginItemSettings();
      } catch {
        return { openAtLogin: false };
      }
    };

    ipcMain.handle('app:info', (event) => {
      if (!fromPanel(event)) throw new Error('forbidden');
      return {
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        packaged: app.isPackaged,
        canCheckUpdates: Boolean(checkForUpdates),
        autoCheckUpdates: prefs.autoCheckUpdates,
        closeToTray: prefs.closeToTray,
        autoStart: Boolean(loginSettings().openAtLogin),
      };
    });

    ipcMain.handle('app:set-pref', (event, input) => {
      if (!fromPanel(event)) throw new Error('forbidden');
      if (!['autoCheckUpdates', 'closeToTray'].includes(input?.key) || typeof input?.value !== 'boolean') {
        throw new Error('未知设置项');
      }
      savePrefs({ [input.key]: input.value });
      return { autoCheckUpdates: prefs.autoCheckUpdates, closeToTray: prefs.closeToTray };
    });

    ipcMain.handle('app:set-login', (event, enabled) => {
      if (!fromPanel(event)) throw new Error('forbidden');
      if (!app.isPackaged) return { ok: false, reason: 'packaged-only' };
      if (mac) {
        app.setLoginItemSettings({ openAtLogin: Boolean(enabled), openAsHidden: true });
      } else {
        app.setLoginItemSettings({
          openAtLogin: Boolean(enabled),
          args: enabled ? ['--hidden'] : [],
        });
      }
      return { ok: true, autoStart: Boolean(loginSettings().openAtLogin) };
    });

    ipcMain.handle('app:check-updates', (event) => {
      if (!fromPanel(event)) throw new Error('forbidden');
      if (!checkForUpdates) return { ok: false, reason: 'unsupported' };
      checkForUpdates();
      return { ok: true };
    });
    let stateTimer;
    const scheduleStateSave = () => {
      clearTimeout(stateTimer);
      stateTimer = setTimeout(() => saveWindowState(window), 400);
    };
    window.on('resize', scheduleStateSave);
    window.on('move', scheduleStateSave);
    window.webContents.on('will-frame-navigate', (event) => {
      event.preventDefault();
      if (/^https:\/\//i.test(event.url)) void shell.openExternal(event.url);
    });
    window.webContents.on('will-redirect', (event) => event.preventDefault());
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    window.on('close', (event) => {
      saveWindowState(window);
      if (shutdown.started) return;
      if (!prefs.closeToTray) return;
      event.preventDefault();
      window.hide();
    });

    await window.loadURL(`${origin}/?shell=${mac ? 'mac' : win ? 'win' : 'other'}`);
    if (shutdown.started) return;
    loaded = true;
    if (!startHidden) showPanel();

    if (!app.isPackaged && process.env.GPU_MONITOR_DEV !== '0') {
      window.webContents.openDevTools({ mode: 'detach' });
    }

    checkForUpdates = startUpdater(prefs.autoCheckUpdates);
    if (process.platform === 'win32' && app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml'))) {
      const { autoUpdater } = createRequire(import.meta.url)('electron-updater');
      checkForUpdates = startWindowsUpdater(autoUpdater, window, dialog, () => finishQuit(() => {
        autoUpdater.once('error', () => {
          dialog.showErrorBox('GPU Monitor 更新失败', '无法启动更新安装程序。请重新打开 GPU Monitor 后重试。');
          app.quit();
        });
        autoUpdater.quitAndInstall(true, true);
      }), prefs.autoCheckUpdates);
    }
    if (mac) {
      // macOS 必须始终有完整菜单：少写 Edit 角色，⌘C/⌘V/⌘A 会直接失效
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu', submenu: [
          { role: 'about' },
          { label: '设置…', accelerator: 'CommandOrControl+,', click: () => {
            showPanel();
            window.webContents.send('shell:open-settings');
          } },
          ...(checkForUpdates ? [{ label: '检查更新…', click: checkForUpdates }] : []),
          { type: 'separator' },
          { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
          { type: 'separator' }, { role: 'quit' },
        ] },
        { role: 'fileMenu' },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        { role: 'windowMenu' },
      ]));
    } else {
      // 无边框窗口不画菜单栏；Windows 的通用操作走系统快捷键，检查更新留在托盘菜单
      Menu.setApplicationMenu(null);
    }

    tray = new Tray(trayImage());
    tray.setToolTip('GPU Monitor');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开面板', click: showPanel },
      ...(checkForUpdates ? [{ label: '检查更新…', click: () => {
        showPanel();
        checkForUpdates();
      } }] : []),
      { label: '退出', click: () => app.quit() },
    ]));
    if (!mac) tray.on('click', showPanel);
  })();

  void startup.catch((err) => {
    console.error(err);

    dialog.showErrorBox('GPU Monitor 启动失败', String(err.message || err));
    finishQuit(() => app.quit());
  });
}
