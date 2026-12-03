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

const SERVER_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'server.js')
  : path.join(__dirname, 'server.js');
const SERVER_BUILD_ID = createHash('sha256')
  .update(fs.readFileSync(SERVER_PATH))
  .update(fs.readFileSync(path.join(path.dirname(SERVER_PATH), 'index.html')))
  .digest('hex');

// Dynamically handles the runtime window shell icon based on production status
const ICON_PATH = app.isPackaged
  ? path.join(__dirname, 'icon.ico') // inside the app.asar bundle at runtime
  : path.join(__dirname, 'icon.ico'); // local root folder during testing

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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
    && health.buildId === SERVER_BUILD_ID
    && health.accountServiceConfigured === Boolean(process.env.DATABASE_URL);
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
  if (!fs.existsSync(SERVER_PATH)) {
    throw new Error(`Cannot find server.js: ${SERVER_PATH}`);
  }

  console.log('Starting server:', SERVER_PATH);

  serverProcess = spawn(
    process.execPath,
    [SERVER_PATH],
    {
      cwd: path.dirname(SERVER_PATH),
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        NODE_PATH: app.isPackaged
          ? [
            path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'),
            path.join(process.resourcesPath, 'app.asar', 'node_modules')
          ].join(path.delimiter)
          : path.join(__dirname, 'node_modules'),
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

function loadPackagedServerConfig() {
  if (!app.isPackaged) {
    dotenv.config({ path: path.join(__dirname, '.env') });
    return;
  }

  const configPath = path.join(app.getPath('userData'), 'account.env');
  if (fs.existsSync(configPath)) {
    dotenv.config({ path: configPath });
  }
}

async function createWindow() {
  loadPackagedServerConfig();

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

  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
