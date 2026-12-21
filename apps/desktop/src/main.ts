import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { app, BrowserWindow, dialog, Menu, session } from 'electron';
import { loopback, runtimeDirectory } from '@data-governor/daemon/discovery';
import { studioRoutes } from '@data-governor/protocol/studio';

const run = promisify(execFile);
const title = 'Data Governor';
const home = dirname(runtimeDirectory());
const profile = join(home, 'desktop');
const backend = join(process.resourcesPath, 'backend');

let studio: BrowserWindow | undefined;
let studioOrigin: string | undefined;
let connecting = false;

function label(zh: string, en: string) {
  return app.getLocale().startsWith('zh') ? zh : en;
}

function isStudioPage(address: URL, origin: string | undefined): boolean {
  return address.protocol === 'http:' && address.origin === origin && address.pathname === '/studio/' &&
    address.username === '' && address.password === '';
}

async function studioAddress(): Promise<URL> {
  const { stdout } = await run(join(backend, process.platform === 'win32' ? 'node.exe' : 'node'), [join(backend, 'launch.mjs')], {
    cwd: backend,
    env: { ...process.env, DG_HOME: home, NODE_OPTIONS: undefined, NODE_PATH: undefined },
    timeout: 20_000,
    maxBuffer: 8_192,
    windowsHide: true,
  });
  const launch = new URL(stdout);
  const ticket = /^#ticket=([a-f0-9]{64})$/.exec(launch.hash)?.[1];
  if (!ticket || !launch.port || launch.hostname !== loopback || !isStudioPage(launch, launch.origin)) {
    throw new Error('Invalid Studio launch reply.');
  }

  const endpoint = new URL(studioRoutes.session, launch.origin);
  studioOrigin = launch.origin;
  const response = await session.defaultSession.fetch(endpoint.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: launch.origin },
    body: JSON.stringify({ ticket }),
    credentials: 'include',
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status !== 204) throw new Error('Studio session could not be established.');
  return new URL('/studio/', launch.origin);
}

async function connect(workspace?: string): Promise<void> {
  if (connecting || !studio) return;
  connecting = true;
  const window = studio;
  const current = new URL(window.webContents.getURL() || 'about:blank');
  const search = isStudioPage(current, studioOrigin) ? current.search : '';
  try {
    const address = await studioAddress();
    if (window.isDestroyed()) return;
    if (workspace === undefined) address.search = search;
    else address.searchParams.set('workspace', workspace);
    await window.loadURL(address.href);
    window.show();
  } catch {
    if (window.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(window, {
      type: 'error', title, message: label('无法连接本地 Studio', 'Cannot connect to local Studio'),
      detail: label('请确认 Daemon 与此 Desktop 版本兼容，且 Daemon 可以提供 Studio 页面。', 'Check that the daemon is compatible with Desktop and can serve Studio.'),
      buttons: [label('重试', 'Retry'), label('关闭 Studio', 'Close Studio')], defaultId: 0, cancelId: 1,
    });
    if (response === 0) {
      connecting = false;
      await connect(workspace);
    } else if (!window.isDestroyed()) {
      window.close();
    }
  } finally {
    connecting = false;
  }
}

async function openWorkspace(): Promise<void> {
  if (!studio || connecting) return;
  const { filePaths } = await dialog.showOpenDialog(studio, {
    title: label('打开工作区', 'Open workspace'), properties: ['openDirectory'],
  });
  if (filePaths[0] !== undefined) await connect(filePaths[0]);
}

async function quit(): Promise<void> {
  if (!studio) return;
  const { response } = await dialog.showMessageBox(studio, {
    type: 'question', title, message: label('退出 Studio？', 'Quit Studio?'),
    detail: label('本地 Daemon 将保持运行，已授权的任务可以继续执行。', 'The local daemon will continue running authorized tasks.'),
    buttons: [label('继续使用 Studio', 'Keep using Studio'), label('退出 Studio 并保留 Daemon', 'Quit Studio and keep daemon running')], defaultId: 0, cancelId: 0,
  });
  if (response === 1) app.quit();
}

async function openStudio(): Promise<void> {
  const browserSession = session.defaultSession;
  await browserSession.setProxy({ mode: 'direct' });
  browserSession.setPermissionCheckHandler(() => false);
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.webRequest.onBeforeRequest(({ url }, callback) => {
    const address = new URL(url);
    callback({ cancel: address.origin !== studioOrigin && address.protocol !== 'data:' });
  });

  studio = new BrowserWindow({
    title, width: 1440, height: 900, minWidth: 720, minHeight: 540, show: false,
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, webviewTag: false, devTools: false,
    },
  });
  studio.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  studio.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !isStudioPage(new URL(event.url), studioOrigin)) event.preventDefault();
  });
  studio.webContents.on('will-redirect', event => event.preventDefault());
  studio.on('closed', () => { studio = undefined; });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: label('文件', 'File'), submenu: [
      { label: label('打开工作区…', 'Open workspace…'), accelerator: 'CmdOrCtrl+O', click: () => void openWorkspace() },
      { label: label('重新连接 Studio', 'Reconnect Studio'), accelerator: 'CmdOrCtrl+R', click: () => void connect() },
      { type: 'separator' },
      { label: label('退出 Studio', 'Quit Studio'), accelerator: 'CmdOrCtrl+Q', click: () => void quit() },
    ] },
    { label: label('编辑', 'Edit'), submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  ]));

  await connect();
}

app.enableSandbox();
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!studio?.isVisible()) return;
    if (studio.isMinimized()) studio.restore();
    studio.focus();
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(openStudio).catch(() => {
    dialog.showErrorBox(title, label('无法启动 Studio。', 'Cannot start Studio.'));
    app.quit();
  });
}
