const { app, BrowserWindow, ipcMain, dialog, screen, net, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

const APP_TITLE = 'M Ref';
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'mp4', 'webm', 'mov', 'm4v'];
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };

let win = null;
let forceClose = false;
let dragTimer = null;
let autoUpdater = null;

/* ---------- cài đặt ---------- */
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { alwaysOnTop: true, opacity: 1, bg: '#2B2D31', grid: true, textColor: '#E8E9EC' };
function loadSettings() {
  try { Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))); } catch { /* lần đầu chạy */ }
}
let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* bỏ qua */ }
  }, 200);
}

const mrefFromArgv = (argv) => argv.slice(1).find((a) => /\.mref$/i.test(a) && fs.existsSync(a)) || null;

function validBounds(b) {
  if (!b || !b.width || !b.height) return null;
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 60 && b.x + b.width > a.x + 60 && b.y < a.y + a.height - 60 && b.y + b.height > a.y - 10;
  });
  return visible ? b : null;
}

function createWindow() {
  const b = validBounds(settings.bounds) || { width: 1100, height: 700 };
  win = new BrowserWindow({
    ...b,
    minWidth: 220,
    minHeight: 160,
    title: APP_TITLE,
    frame: false,
    resizable: true,
    backgroundColor: settings.bg || '#2B2D31',
    alwaysOnTop: !!settings.alwaysOnTop,
    autoHideMenuBar: true,
    show: false,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenu(null);
  if (settings.opacity && settings.opacity < 1) win.setOpacity(settings.opacity);
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('blur', stopDrag);
  win.on('close', (e) => {
    if (!win.isFullScreen() && !win.isMaximized() && !win.isMinimized()) settings.bounds = win.getBounds();
    try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* bỏ qua */ }
    if (!forceClose) { e.preventDefault(); win.webContents.send('close-request'); }
  });
  win.on('closed', () => { win = null; });
}

function stopDrag() { clearInterval(dragTimer); dragTimer = null; }

/* ---------- IPC ---------- */
ipcMain.handle('init', () => ({
  version: app.getVersion(),
  packaged: app.isPackaged,
  settings,
  openPath: mrefFromArgv(process.argv),
}));
ipcMain.on('settings', (_e, patch) => { Object.assign(settings, patch); saveSettings(); });

ipcMain.handle('open-dialog', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Mở file M Ref', properties: ['openFile'], filters: [{ name: 'M Ref', extensions: ['mref'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return { path: r.filePaths[0], data: await fs.promises.readFile(r.filePaths[0]) };
});
ipcMain.handle('read-file', async (_e, p) => {
  if (typeof p !== 'string' || !/\.mref$/i.test(p)) return null;
  return { path: p, data: await fs.promises.readFile(p) };
});
ipcMain.handle('save-file', async (_e, p, data, name) => {
  if (!p) {
    const r = await dialog.showSaveDialog(win, { title: 'Lưu file M Ref', defaultPath: name || 'ref.mref', filters: [{ name: 'M Ref', extensions: ['mref'] }] });
    if (r.canceled || !r.filePath) return null;
    p = /\.mref$/i.test(r.filePath) ? r.filePath : r.filePath + '.mref';
  }
  const tmp = p + '.tmp';
  await fs.promises.writeFile(tmp, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  await fs.promises.rename(tmp, p);
  return p;
});
ipcMain.handle('pick-images', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Thêm ảnh / video', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Ảnh và video', extensions: IMAGE_EXT }] });
  if (r.canceled) return [];
  const out = [];
  for (const f of r.filePaths) {
    const ext = path.extname(f).slice(1).toLowerCase();
    if (!MIME[ext]) continue;
    out.push({ name: path.basename(f), mime: MIME[ext], data: await fs.promises.readFile(f) });
  }
  return out;
});
const MEDIA_RE = /^(image\/(png|jpeg|gif|webp|bmp)|video\/(mp4|webm|quicktime|x-m4v))$/;
const MAX_FETCH = 500 * 1024 * 1024;
async function fetchMedia(url, depth) {
  if (!/^https?:\/\//i.test(url)) return null;
  const res = await net.fetch(url);
  if (!res.ok) return null;
  const mime = (res.headers.get('content-type') || '').split(';')[0].trim();
  if (MEDIA_RE.test(mime)) {
    if (+(res.headers.get('content-length') || 0) > MAX_FETCH) return null;
    return { name: decodeURIComponent(new URL(url).pathname.split('/').pop() || 'media'), mime, data: Buffer.from(await res.arrayBuffer()) };
  }
  // Kéo 1 pin từ Pinterest: trang web của pin chứa link video mp4 / ảnh gốc
  if (depth || mime !== 'text/html' || !/(^|\.)(pinterest\.[a-z.]+|pin\.it)$/i.test(new URL(res.url || url).hostname)) return null;
  const html = (await res.text()).replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  const vids = [...new Set(html.match(/https:\/\/v1\.pinimg\.com\/videos\/[^"'\\\s]+?\.mp4/g) || [])];
  vids.sort((a, b) => (parseInt((b.match(/(\d+)p/) || [])[1] || 0, 10)) - (parseInt((a.match(/(\d+)p/) || [])[1] || 0, 10)));
  for (const v of vids.slice(0, 3)) { const r = await fetchMedia(v, 1).catch(() => null); if (r) return r; }
  const og = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
  return og ? fetchMedia(og[1].replace(/&amp;/g, '&'), 1).catch(() => null) : null;
}
ipcMain.handle('fetch-image', async (_e, url) => { try { return await fetchMedia(String(url), 0); } catch { return null; } });

ipcMain.on('always-on-top', (_e, b) => { if (win) win.setAlwaysOnTop(!!b); settings.alwaysOnTop = !!b; saveSettings(); });
ipcMain.on('opacity', (_e, v) => { v = Math.min(1, Math.max(0.2, +v || 1)); if (win) win.setOpacity(v); settings.opacity = v; saveSettings(); });
ipcMain.on('fullscreen', () => { if (win) win.setFullScreen(!win.isFullScreen()); });
ipcMain.on('minimize', () => { if (win) win.minimize(); });
ipcMain.on('close-now', () => { forceClose = true; if (win) win.close(); });

// Giữ chuột phải kéo = di chuyển cửa sổ: cửa sổ bám theo con trỏ cho tới khi nhả chuột
ipcMain.on('drag-start', () => {
  if (!win || win.isFullScreen() || win.isMaximized()) return;
  const c = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const off = { x: c.x - b.x, y: c.y - b.y };
  stopDrag();
  dragTimer = setInterval(() => {
    if (!win) return stopDrag();
    const p = screen.getCursorScreenPoint();
    win.setBounds({ x: p.x - off.x, y: p.y - off.y, width: b.width, height: b.height });
  }, 8);
});
ipcMain.on('drag-end', stopDrag);

// Cửa sổ quá nhỏ để chứa menu vẽ trong app: dùng menu của Windows (không bị cắt theo khung cửa sổ)
ipcMain.on('native-menu', (_e, tpl) => {
  const conv = (list) => list.map((m) => m.sep ? { type: 'separator' } : {
    label: String(m.label), enabled: !m.off, accelerator: undefined,
    type: m.chk !== undefined ? 'checkbox' : 'normal', checked: !!m.chk,
    submenu: m.sub ? conv(m.sub) : undefined,
    click: m.cmd ? () => { if (win) win.webContents.send('menu-cmd', String(m.cmd)); } : undefined,
  });
  if (win && Array.isArray(tpl)) Menu.buildFromTemplate(conv(tpl)).popup({ window: win });
});

/* ---------- tự cập nhật ---------- */
const sendUpdate = (data) => { if (win) win.webContents.send('update', data); };
function setupUpdater() {
  if (!app.isPackaged) return;
  try {
    autoUpdater = require('electron-updater').autoUpdater;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => sendUpdate({ state: 'checking' }));
    autoUpdater.on('update-available', (i) => sendUpdate({ state: 'available', version: i.version }));
    autoUpdater.on('update-not-available', () => sendUpdate({ state: 'latest' }));
    autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (i) => sendUpdate({ state: 'downloaded', version: i.version }));
    autoUpdater.on('error', () => sendUpdate({ state: 'error' }));
  } catch { autoUpdater = null; }
}
ipcMain.handle('update-check', async () => {
  if (!autoUpdater) return 'dev';
  try { await autoUpdater.checkForUpdates(); } catch { sendUpdate({ state: 'error' }); }
  return 'ok';
});
ipcMain.on('update-download', () => { if (autoUpdater) autoUpdater.downloadUpdate().catch(() => sendUpdate({ state: 'error' })); });
ipcMain.on('update-install', () => { if (autoUpdater) { forceClose = true; autoUpdater.quitAndInstall(true, true); } });

/* ---------- khởi động ---------- */
app.whenReady().then(() => {
  loadSettings();
  createWindow();
  setupUpdater();
});
app.on('window-all-closed', () => app.quit());

// Mất shortcut trong Start Menu thì tạo lại khi mở app, để gõ tên trong Start là tìm ra.
// (Bộ cài không tạo lại shortcut khi cập nhật.) Chỉ chạy với bản đã cài, bỏ qua bản DEV / portable.
require('electron').app.whenReady().then(() => {
  const { app, shell } = require('electron'), fs = require('fs'), path = require('path');
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    const dir = path.dirname(process.execPath), name = 'M Ref.lnk';
    if (!fs.readdirSync(dir).some(f => /^uninstall .*\.exe$/i.test(f))) return;
    const menus = [app.getPath('appData'), process.env.ProgramData || 'C:\\ProgramData']
      .map(d => path.join(d, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
    const has = (d, deep) => {
      try { return fs.readdirSync(d, { withFileTypes: true }).some(e => e.isDirectory() ? deep && has(path.join(d, e.name), false) : e.name.toLowerCase() === name.toLowerCase()); } catch { return false; }
    };
    if (menus.some(d => has(d, true))) return;
    fs.mkdirSync(menus[0], { recursive: true });
    shell.writeShortcutLink(path.join(menus[0], name), 'create', { target: process.execPath, cwd: dir, appUserModelId: 'com.mondiro.mref' });
  } catch (e) { console.error('start menu shortcut:', e); }
});
