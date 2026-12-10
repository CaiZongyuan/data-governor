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

function isStudioPage(address: URL, origin: string | undefined): boolean {
  return address.protocol === 'http:' && address.origin === origin && address.pathname === '/studio/' &&
    address.username === '' && address.password === '';
}

async function studioAddress(): Promise<URL> {
  const { stdout } = await run(join(backend, 'node.exe'), [join(backend, 'launch.mjs')], {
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
      type: 'error', title, message: '无法连接本地 Studio',
      detail: '请确认 Daemon 与此 Desktop 版本兼容，且 Daemon 可以提供 Studio 页面。',
      buttons: ['重试', '关闭 Studio'], defaultId: 0, cancelId: 1,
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
    title: '打开工作区', properties: ['openDirectory'],
  });
  if (filePaths[0] !== undefined) await connect(filePaths[0]);
}

async function quit(): Promise<void> {
  if (!studio) return;
  const { response } = await dialog.showMessageBox(studio, {
    type: 'question', title, message: '退出 Studio？',
    detail: '本地 Daemon 将保持运行，已授权的任务可以继续执行。',
    buttons: ['继续使用 Studio', '退出 Studio 并保留 Daemon'], defaultId: 0, cancelId: 0,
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
    { label: '文件', submenu: [
      { label: '打开工作区…', accelerator: 'Ctrl+O', click: () => void openWorkspace() },
      { label: '重新连接 Studio', accelerator: 'Ctrl+R', click: () => void connect() },
      { type: 'separator' },
      { label: '退出 Studio', accelerator: 'Ctrl+Q', click: () => void quit() },
    ] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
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
    dialog.showErrorBox(title, '无法启动 Studio。');
    app.quit();
  });
}
