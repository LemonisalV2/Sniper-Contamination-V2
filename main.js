const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const net = require('node:net');
const dotenv = require('dotenv');

// Fix: Updated the application name casing to match your new branding
app.setName('Sniper Contamination');

// Separate production executable configuration from the development runtime cache
if (app.isPackaged) {
  // Bumped to -v3 to break deep Windows registry caching rules for your logo icon
  app.setAppUserModelId('com.yourname.snipercontamination.main-v3');
} else {
  // Bumped dev mode to -v6 to force local environment sandbox updates
  app.setAppUserModelId('com.yourname.snipercontamination-dev-v6');
}

let serverProcess = null;
let mainWindow = null;
let quitting = false;

const HOST = '127.0.0.1';
let port = 3000;
let serverUrl = '';
const LAST_PORT = 3010;

const PACKAGED_SERVER_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'server.js')
  : path.join(__dirname, 'server.js');
const PACKAGED_ACCOUNT_API_URL = 'https://sniper-contamination-v2.onrender.com';
let workspacePath = null;
let serverPath = PACKAGED_SERVER_PATH;
let serverBuildId = '';
let workspaceWatcher = null;
let workspaceReloadTimer = null;
let workspaceServerRestarting = false;

// Dynamically handles the runtime window shell icon based on production status
const ICON_PATH = app.isPackaged
  ? path.join(__dirname, 'icon.ico') // inside the app.asar bundle at runtime
  : path.join(__dirname, 'icon.ico'); // local root folder during testing

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getServerBuildId(candidateServerPath = serverPath) {
  return createHash('sha256')
    .update(fs.readFileSync(candidateServerPath))
    .update(fs.readFileSync(path.join(path.dirname(candidateServerPath), 'index.html')))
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
          resolve(typeof health.buildId === 'string'
            && typeof health.accountServiceConfigured === 'boolean'
            && typeof health.accountServiceMode === 'string'
            ? health
            : null);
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
  return health
    && health.buildId === serverBuildId
    && health.accountServiceMode === getAccountServiceMode()
    && health.accountServiceConfigured === (getAccountServiceMode() !== 'none');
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

  throw new Error(
    `Game server did not start on port ${port}.`
  );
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
        PORT: String(port)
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

function isWorkspaceDirectory(candidatePath) {
  return typeof candidatePath === 'string'
    && fs.existsSync(path.join(candidatePath, 'server.js'))
    && fs.existsSync(path.join(candidatePath, 'index.html'));
}

async function configureWorkspaceLiveReload() {
  if (!app.isPackaged) return;

  const configPath = path.join(app.getPath('userData'), 'live-reload-workspace.json');
  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (isWorkspaceDirectory(config.workspacePath)) {
        workspacePath = config.workspacePath;
      } else {
        console.warn('Saved live-reload workspace is no longer available:', config.workspacePath);
      }
    } catch (error) {
      console.error('Unable to read live-reload workspace configuration:', error);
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
    fs.writeFileSync(configPath, JSON.stringify({ workspacePath }, null, 2));
  }

  serverPath = path.join(workspacePath, 'server.js');
  serverBuildId = getServerBuildId();
  console.log('Live reload enabled for workspace:', workspacePath);
}

function scheduleWorkspaceReload(filename) {
  if (!workspacePath || !mainWindow || !filename) return;
  const changedFile = String(filename);
  if (!/\.(html|css|js|json|png|jpe?g|svg|mp3|webp|ico)$/i.test(changedFile)) return;

  clearTimeout(workspaceReloadTimer);
  workspaceReloadTimer = setTimeout(() => {
    const normalizedName = changedFile.toLowerCase();
    if (normalizedName === 'main.js' || normalizedName === 'preload.js') {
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
    workspaceWatcher = fs.watch(workspacePath, { persistent: false }, (_eventType, filename) => {
      scheduleWorkspaceReload(filename);
    });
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
      const stopped = new Promise(resolve => oldServer.once('exit', resolve));
      if (oldServer.exitCode === null && oldServer.signalCode === null) oldServer.kill();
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

async function createWindow() {
  loadPackagedServerConfig();
  await configureWorkspaceLiveReload();
  if (!serverBuildId) serverBuildId = getServerBuildId();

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
    icon: ICON_PATH, // <--- UPDATED VARIABLE TO GRAB ACCURATE RUNTIME PATH
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true
    }
  });
  // 🔒 Lock Electron game zoom to 100%
  mainWindow.webContents.setVisualZoomLevelLimits(0, 0);
  mainWindow.webContents.setZoomFactor(1);
  // 🔒 ULTIMATE FIX: Block the game server/HTML from changing the native top title bar casing
  mainWindow.on('page-title-updated', (event) => {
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

  await mainWindow.loadURL(serverUrl);
  watchWorkspace();
}

ipcMain.on('quit-app', () => {
  app.quit();
});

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
