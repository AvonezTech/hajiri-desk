import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, nativeImage, shell, Tray } from 'electron';
import { startHajiriDeskServer, type StartedServer } from '../server/index';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let deskServer: StartedServer | null = null;
let isQuitting = false;
let serverClosed = false;

const isDev = Boolean(process.env.ELECTRON_START_URL);
app.setName('Hajiri-Desk');
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('class', 'com.avonez.hajiridesk');
}
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

async function createWindow(apiBaseUrl: string) {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'Hajiri-Desk',
    backgroundColor: '#F3F5F7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--api-base-url=${apiBaseUrl}`],
    },
  });

  if (isDev && process.env.ELECTRON_START_URL) {
    await mainWindow.loadURL(process.env.ELECTRON_START_URL);
  } else {
    await mainWindow.loadURL(apiBaseUrl);
  }

  mainWindow.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function setupTray(apiBaseUrl: string) {
  // 16x16 minimal teal square PNG data URL for cross-platform tray icon
  const icon = nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIklEQVR42mNgYGBg+P//fwYGBgZGBrIBI8OoAaMGjBowAAAwlQQR0p4V5QAAAABJRU5ErkJggg=='
  );

  tray = new Tray(icon);
  tray.setToolTip('Hajiri-Desk — ZKTeco Attendance Sync');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open Hajiri-Desk',
      click: () => {
        mainWindow?.show();
        mainWindow?.focus();
      },
    },
    {
      label: 'Sync All Terminals Now',
      click: () => {
        if (deskServer) {
          void deskServer.syncEngine.syncAll('manual').catch(() => {});
        } else if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('hajiri:tray-sync');
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit Hajiri-Desk',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => {
    if (mainWindow?.isVisible()) {
      mainWindow.focus();
    } else {
      mainWindow?.show();
    }
  });
}

function registerIpc(apiBaseUrl: string, dataDir: string) {
  ipcMain.handle('hajiri:get-runtime', () => ({
    apiBaseUrl,
    dataDir,
    platform: process.platform,
    version: app.getVersion(),
  }));

  ipcMain.handle('hajiri:open-data-dir', async () => {
    await shell.openPath(dataDir);
  });

  ipcMain.handle('hajiri:open-external', async (_event, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    const dataDir = path.join(app.getPath('userData'), 'data');
    const dbPath = path.join(dataDir, 'hajiri-desk.sqlite');

    let apiBaseUrl = 'http://127.0.0.1:4377';

    // In dev mode (`npm run dev`), `dev:server` already listens on 4377; in production Electron boots Express in-process
    if (!isDev) {
      deskServer = await startHajiriDeskServer({
        host: '127.0.0.1',
        port: Number(process.env.HAJIRI_DESK_PORT || 4377),
        dbPath,
      });
      apiBaseUrl = deskServer.url;
    }

    registerIpc(apiBaseUrl, dataDir);
    setupTray(apiBaseUrl);
    await createWindow(apiBaseUrl);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow(apiBaseUrl);
      } else {
        mainWindow?.show();
      }
    });
  });
}

app.on('before-quit', (event) => {
  isQuitting = true;
  if (deskServer && !serverClosed) {
    event.preventDefault();
    const closing = deskServer;
    deskServer = null;
    void closing
      .close()
      .catch(() => {})
      .finally(() => {
        serverClosed = true;
        app.quit();
      });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});
