
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const net = require('node:net');
const dns = require('node:dns').promises;
const os = require('node:os');
const dotenv = require('dotenv');

// ==========================================
// APPLICATION IDENTITY
// ==========================================

app.setName('Sniper Contamination');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.lemonisalv2.snipercontamination');
}

// ==========================================
// SINGLE INSTANCE PROTECTION
// ==========================================

let serverProcess = null;
let mainWindow = null;
let quitting = false;
let secondInstanceRequested = false;

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    secondInstanceRequested = true;
    focusMainWindow();
  });
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.show();
  mainWindow.focus();

  secondInstanceRequested = false;
}

// ==========================================
// SERVER CONFIGURATION
// ==========================================

const HOST = '127.0.0.1';
let port = 3000;
let serverUrl = '';
const LAST_PORT = 3010;

const PACKAGED_SERVER_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'server.js')
  : path.join(__dirname, 'server.js');

const PACKAGED_ACCOUNT_API_URL =
  'https://sniper-contamination-v2.onrender.com';

let workspacePath = null;
let serverPath = PACKAGED_SERVER_PATH;
let serverBuildId = '';
let workspaceWatcher = null;
let workspaceReloadTimer = null;
let workspaceServerRestarting = false;

const ICON_PATH = path.join(__dirname, 'icon.ico');

// ==========================================
// NETWORK DIAGNOSTICS
// ==========================================

function readWindowsWifiInfo(timeoutMs = 1800) {
  if (process.platform !== 'win32') {
    return Promise.resolve({
      wifiConnected: false,
      signalPercent: null
    });
  }

  return new Promise(resolve => {
    let settled = false;
    let output = '';
    let child = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch { }

      finish({
        wifiConnected: false,
        signalPercent: null
      });
    }, timeoutMs);

    try {
      child = spawn(
        'netsh',
        ['wlan', 'show', 'interfaces'],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore']
        }
      );
    } catch {
      finish({
        wifiConnected: false,
        signalPercent: null
      });
      return;
    }

    child.stdout.on('data', chunk => {
      output += chunk.toString();

      if (output.length > 32768) {
        try {
          child.kill();
        } catch { }

        finish({
          wifiConnected: false,
          signalPercent: null
        });
      }
    });

    child.on('error', () => {
      finish({
        wifiConnected: false,
        signalPercent: null
      });
    });

    child.on('close', () => {
      const stateMatch = output.match(
        /^\s*State\s*:\s*(.+?)\s*$/im
      );

      const signalMatch = output.match(
        /^\s*Signal\s*:\s*(\d+)\s*%/im
      );

      const wifiConnected = Boolean(
        stateMatch &&
        stateMatch[1].trim().toLowerCase() === 'connected'
      );

      const parsedSignal = signalMatch
        ? Number(signalMatch[1])
        : null;

      finish({
        wifiConnected,
        signalPercent:
          wifiConnected && Number.isFinite(parsedSignal)
            ? Math.max(0, Math.min(100, parsedSignal))
            : null
      });
    });
  });
}

function getActiveNetworkInterfaces() {
  const interfaces = os.networkInterfaces();
  const active = [];

  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!Array.isArray(addresses)) continue;

    const hasUsableAddress = addresses.some(address => {
      if (address.internal) return false;

      if (address.family === 'IPv4') {
        return !address.address.startsWith('169.254.');
      }

      if (address.family === 'IPv6') {
        const value = address.address.toLowerCase();

        return !value.startsWith('fe80:') && value !== '::1';
      }

      return false;
    });

    if (hasUsableAddress) active.push(name);
  }

  return active;
}

async function getNetworkDiagnostics() {
  const [wifiInfo, activeInterfaces] = await Promise.all([
    readWindowsWifiInfo(),
    Promise.resolve(getActiveNetworkInterfaces())
  ]);

  const networkConnected =
    wifiInfo.wifiConnected || activeInterfaces.length > 0;

  const ethernetConnected = activeInterfaces.some(name =>
    /(ethernet|以太网|^eth\d|^en\d)/i.test(name)
  );

  let connectionType = 'none';

  if (wifiInfo.wifiConnected) {
    connectionType = 'wifi';
  } else if (ethernetConnected) {
    connectionType = 'ethernet';
  } else if (networkConnected) {
    connectionType = 'other';
  }

  return {
    networkConnected,
    wifiConnected: wifiInfo.wifiConnected,
    signalPercent: wifiInfo.signalPercent,
    wifiSignalPercent: wifiInfo.signalPercent,
    connectionType,
    activeInterfaces
  };
}

function isTrustedNetworkRequest(event) {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === event.sender.mainFrame
  );
}

ipcMain.handle('get-network-diagnostics', async event => {
  if (!isTrustedNetworkRequest(event)) {
    throw new Error('Unauthorized network diagnostics request.');
  }

  return getNetworkDiagnostics();
});

ipcMain.handle('get-wifi-signal-strength', async event => {
  if (!isTrustedNetworkRequest(event)) {
    throw new Error('Unauthorized Wi-Fi signal request.');
  }

  const result = await readWindowsWifiInfo();
  return result.signalPercent;
});

// ==========================================
// AUTOMATIC UPDATER
// ==========================================

let autoUpdater = null;
let updaterInitialized = false;

function hasInternetForUpdates(timeoutMs = 1800) {
  return new Promise(resolve => {
    let settled = false;

    const finish = online => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(online);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    dns.lookup('github.com')
      .then(() => finish(true))
      .catch(() => finish(false));
  });
}

function initializeAutoUpdater() {
  if (!app.isPackaged || updaterInitialized || quitting) return;

  updaterInitialized = true;

  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    console.warn('Automatic updates are unavailable:', error);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on('error', error => {
    console.warn('Automatic update check/download failed:', error);
  });

  autoUpdater.on('update-downloaded', async info => {
    if (quitting) return;

    const version = info?.version || 'a new version';

    if (!mainWindow || mainWindow.isDestroyed()) {
      autoUpdater.quitAndInstall();
      return;
    }

    try {
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Sniper Contamination update ready',
        message: `Version ${version} has been downloaded.`,
        detail: 'Restart Sniper Contamination now to install the update, or choose Later to install it when you next close the game.',
        buttons: ['Restart now', 'Later'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });

      if (result.response === 0 && !quitting) {
        autoUpdater.quitAndInstall();
      }
    } catch (error) {
      console.warn('Could not display the update-ready dialog:', error);
    }
  });

  setTimeout(async () => {
    if (quitting || !autoUpdater) return;

    const online = await hasInternetForUpdates();

    if (!online || quitting) {
      console.log('No internet connection detected; skipping update check.');
      return;
    }

    try {
      await autoUpdater.checkForUpdates();
    } catch (error) {
      console.warn(
        'Update check failed; continuing without an update:',
        error
      );
    }
  }, 2000);
}

// ==========================================
// APPLICATION CONFIGURATION
// ==========================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getServerBuildId(candidateServerPath = serverPath) {
  return createHash('sha256')
    .update(fs.readFileSync(candidateServerPath))
    .update(fs.readFileSync(
      path.join(path.dirname(candidateServerPath), 'index.html')
    ))
    .digest('hex');
}

function getAccountServiceMode() {
  if (process.env.ACCOUNT_API_URL) return 'proxy';
  return process.env.DATABASE_URL ? 'direct' : 'none';
}

function getRunningServerHealth(serverPort) {
  return new Promise(resolve => {
    const request = http.get({
      host: HOST,
      port: serverPort,
      path: '/api/health',
      timeout: 1000
    }, response => {
      let body = '';

      response.setEncoding('utf8');

      response.on('data', chunk => {
        body += chunk;

        if (body.length > 1024) request.destroy();
      });

      response.on('end', () => {
        if (response.statusCode !== 200) {
          resolve(null);
          return;
        }

        try {
          const health = JSON.parse(body);

          resolve(
            typeof health.buildId === 'string' &&
              typeof health.accountServiceConfigured === 'boolean' &&
              typeof health.accountServiceMode === 'string'
              ? health
              : null
          );
        } catch {
          resolve(null);
        }
      });
    });

    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}

function isCurrentServer(health) {
  return Boolean(
    health &&
    health.buildId === serverBuildId &&
    health.accountServiceMode === getAccountServiceMode() &&
    health.accountServiceConfigured ===
    (getAccountServiceMode() !== 'none')
  );
}

function findAvailablePort(preferredPort) {
  return new Promise((resolve, reject) => {
    const tester = net.createServer();

    tester.once('error', error => {
      if (error.code !== 'EADDRINUSE' || preferredPort >= LAST_PORT) {
        reject(error);
        return;
      }

      findAvailablePort(preferredPort + 1).then(resolve, reject);
    });

    tester.listen(preferredPort, '0.0.0.0', () => {
      const address = tester.address();

      tester.close(error => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

async function findCurrentServer() {
  for (let candidatePort = 3000; candidatePort <= LAST_PORT; candidatePort++) {
    const health = await getRunningServerHealth(candidatePort);

    if (isCurrentServer(health)) return candidatePort;
  }

  return null;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (quitting) {
      throw new Error('App is shutting down.');
    }

    if (isCurrentServer(await getRunningServerHealth(port))) {
      return;
    }

    await sleep(250);
  }

  throw new Error(`Game server did not start on port ${port}.`);
}

function startServer() {
  if (!fs.existsSync(serverPath)) {
    throw new Error(`Cannot find server.js: ${serverPath}`);
  }

  console.log('Starting server:', serverPath);

  serverProcess = spawn(
    process.execPath,
    [serverPath],
    {
      cwd: path.dirname(serverPath),

      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',

        NODE_PATH: [
          path.join(path.dirname(serverPath), 'node_modules'),
          ...(app.isPackaged ? [
            path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'),
            path.join(process.resourcesPath, 'app.asar', 'node_modules')
          ] : [])
        ].join(path.delimiter),

        ACCOUNT_API_URL: process.env.ACCOUNT_API_URL || '',
        HOST: '0.0.0.0',
        PORT: String(port),
        LAN_DISCOVERY: '1'
      },

      stdio: 'ignore',
      windowsHide: true
    }
  );

  serverProcess.on('error', error => {
    console.error('Server startup error:', error);
  });

  serverProcess.on('exit', (code, signal) => {
    console.log('Server exited:', code, signal);
    serverProcess = null;
  });
}

// ==========================================
// WORKSPACE LIVE RELOAD
// ==========================================

function isWorkspaceDirectory(candidatePath) {
  return typeof candidatePath === 'string' &&
    fs.existsSync(path.join(candidatePath, 'server.js')) &&
    fs.existsSync(path.join(candidatePath, 'index.html'));
}

async function configureWorkspaceLiveReload() {
  if (!app.isPackaged) return;

  const configPath = path.join(
    app.getPath('userData'),
    'live-reload-workspace.json'
  );

  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

      if (isWorkspaceDirectory(config.workspacePath)) {
        workspacePath = config.workspacePath;
      } else {
        console.warn(
          'Saved live-reload workspace is no longer available:',
          config.workspacePath
        );
      }
    } catch (error) {
      console.error(
        'Unable to read live-reload workspace configuration:',
        error
      );
    }
  }

  if (!workspacePath) {
    const selection = await dialog.showOpenDialog({
      title: 'Choose the Sniper Contamination source folder for live reload',
      message: 'Select the folder containing server.js and index.html. The installed app will use these files when it starts.',
      properties: ['openDirectory']
    });

    if (selection.canceled || !selection.filePaths[0]) return;

    const selectedPath = selection.filePaths[0];

    if (!isWorkspaceDirectory(selectedPath)) {
      await dialog.showMessageBox({
        type: 'error',
        title: 'Invalid source folder',
        message: 'The selected folder must contain both server.js and index.html.'
      });

      return;
    }

    workspacePath = selectedPath;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });

    fs.writeFileSync(
      configPath,
      JSON.stringify({ workspacePath }, null, 2)
    );
  }

  serverPath = path.join(workspacePath, 'server.js');
  serverBuildId = getServerBuildId();

  console.log('Live reload enabled for workspace:', workspacePath);
}

function scheduleWorkspaceReload(filename) {
  if (!workspacePath || !mainWindow || !filename) return;

  const changedFile = String(filename);

  if (!/\.(html|css|js|json|png|jpe?g|svg|mp3|webp|ico)$/i.test(changedFile)) {
    return;
  }

  clearTimeout(workspaceReloadTimer);

  workspaceReloadTimer = setTimeout(() => {
    const normalizedName = changedFile.toLowerCase();

    if (
      normalizedName === 'main.js' ||
      normalizedName === 'preload.js'
    ) {
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Rebuild required',
        message: 'Changes to main.js or preload.js are part of the installed Electron app and cannot be hot-reloaded. Rebuild and reinstall the setup to apply them.'
      });

      return;
    }

    if (normalizedName === 'server.js') {
      restartWorkspaceServer().catch(error => {
        console.error('Unable to restart the workspace server:', error);

        if (mainWindow && !mainWindow.isDestroyed()) {
          dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: 'Workspace server restart failed',
            message: error.message || 'The workspace server could not be restarted.'
          });
        }
      });

      return;
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reloadIgnoringCache();
    }
  }, 250);
}

function watchWorkspace() {
  if (!workspacePath || workspaceWatcher) return;

  try {
    workspaceWatcher = fs.watch(
      workspacePath,
      { recursive: true, persistent: false },
      (_eventType, filename) => {
        if (filename) scheduleWorkspaceReload(filename);
      }
    );
  } catch (error) {
    console.error('Workspace live-reload watcher failed:', error);

    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Live reload unavailable',
      message: error.message || 'The app could not watch the selected workspace folder.'
    });

    return;
  }

  workspaceWatcher.on('error', error => {
    console.error('Workspace live-reload watcher failed:', error);

    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Live reload unavailable',
      message: error.message || 'The workspace file watcher stopped.'
    });

    workspaceWatcher.close();
    workspaceWatcher = null;
  });
}

async function restartWorkspaceServer() {
  if (workspaceServerRestarting || !workspacePath) return;

  workspaceServerRestarting = true;

  try {
    if (serverProcess) {
      const oldServer = serverProcess;

      const stopped = new Promise(resolve => {
        if (oldServer.exitCode !== null || oldServer.signalCode !== null) {
          resolve();
        } else {
          oldServer.once('exit', resolve);
          oldServer.kill();
        }
      });

      await stopped;
    }

    serverProcess = null;
    serverBuildId = getServerBuildId();

    startServer();
    await waitForServer();

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reloadIgnoringCache();
    }
  } finally {
    workspaceServerRestarting = false;
  }
}

// ==========================================
// ACCOUNT CONFIGURATION
// ==========================================

function loadPackagedServerConfig() {
  if (!app.isPackaged) {
    dotenv.config({ path: path.join(__dirname, '.env') });
    return;
  }

  const configPath = path.join(app.getPath('userData'), 'account.env');

  if (fs.existsSync(configPath)) {
    dotenv.config({ path: configPath });
  }

  if (!process.env.ACCOUNT_API_URL) {
    process.env.ACCOUNT_API_URL = PACKAGED_ACCOUNT_API_URL;
  }
}

// ==========================================
// CREATE GAME WINDOW
// ==========================================

async function createWindow() {
  loadPackagedServerConfig();

  await configureWorkspaceLiveReload();

  if (quitting) return;

  if (!serverBuildId) {
    serverBuildId = getServerBuildId();
  }

  const currentServerPort = await findCurrentServer();

  if (currentServerPort !== null) {
    port = currentServerPort;
    serverUrl = `http://${HOST}:${port}`;
  } else {
    port = await findAvailablePort(port);
    serverUrl = `http://${HOST}:${port}`;
    startServer();
  }

  await waitForServer();

  if (quitting) return;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    backgroundColor: '#02040a',
    autoHideMenuBar: true,
    icon: ICON_PATH,

    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true
    }
  });
  // Match the actual window's taskbar identity to the application.
  if (process.platform === 'win32') {
    mainWindow.setAppDetails({
      appId: 'com.lemonisalv2.snipercontamination',
      appIconPath: ICON_PATH
    });
  }
  // Keep game zoom at 100%.
  // Do not use setVisualZoomLevelLimits(0, 0).
  mainWindow.webContents.setZoomFactor(1);

  mainWindow.on('page-title-updated', event => {
    event.preventDefault();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.on(
    'did-fail-load',
    (event, errorCode, errorDescription, validatedURL) => {
      console.error('Page failed to load:', {
        errorCode,
        errorDescription,
        validatedURL
      });
    }
  );

  await mainWindow.loadURL(`${serverUrl}/?platform=electron`);

  watchWorkspace();

  // Handle another launch that happened during startup.
  if (secondInstanceRequested) {
    focusMainWindow();
  }

  initializeAutoUpdater();
}

// ==========================================
// APP EVENTS
// ==========================================

ipcMain.on('quit-app', () => {
  app.quit();
});

if (gotSingleInstanceLock) {
  app.whenReady()
    .then(createWindow)
    .catch(error => {
      console.error('Failed to launch Sniper Contamination:', error);

      dialog.showErrorBox(
        'Sniper Contamination could not start',
        `${error.message || 'The game server did not start.'}\n\nCheck the app account configuration and try again.`
      );

      app.quit();
    });
}

app.on('before-quit', () => {
  quitting = true;

  clearTimeout(workspaceReloadTimer);

  if (workspaceWatcher) {
    workspaceWatcher.close();
    workspaceWatcher = null;
  }

  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
