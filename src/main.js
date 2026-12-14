'use strict';
/* ==========================================================================
   VolumeForge — Electron 外壳
   只做三件事：拉起 Python 音频服务、开一个无边框窗口、注册全局热键
   ========================================================================== */

const { app, BrowserWindow, ipcMain, dialog, globalShortcut, Menu } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

let win = null;
let pyProc = null;
let port = 0;
let quitting = false;

const SERVER = path.join(__dirname, 'server.py');

/* ---------------------------------------------------------------- Python */
function findPython() {
  const cands = [];
  // 1) 随应用一起放置的便携 Python（可选）
  const bundled = [
    path.join(process.resourcesPath || '', 'python', 'python.exe'),
    path.join(__dirname, '..', 'python', 'python.exe'),
  ];
  for (const p of bundled) {
    if (p && fs.existsSync(p)) cands.push({ cmd: p, args: [] });
  }
  // 2) 环境变量显式指定
  if (process.env.VF_PYTHON) cands.push({ cmd: process.env.VF_PYTHON, args: [] });
  // 3) 系统安装
  cands.push({ cmd: 'py', args: ['-3'] }, { cmd: 'python', args: [] }, { cmd: 'python3', args: [] });
  for (const c of cands) {
    try {
      const r = spawnSync(c.cmd, [...c.args, '-c', 'import sys;print(sys.version_info[0])'], {
        encoding: 'utf8', windowsHide: true, timeout: 8000,
      });
      if (r.status === 0 && (r.stdout || '').trim().startsWith('3')) return c;
    } catch (_) { /* 继续尝试下一个 */ }
  }
  return null;
}

function startServer() {
  return new Promise((resolve, reject) => {
    const py = findPython();
    if (!py) {
      reject(new Error('未找到 Python 3 运行环境。请安装 Python 3.9+ 后重试。'));
      return;
    }
    pyProc = spawn(py.cmd, [...py.args, SERVER], {
      cwd: __dirname,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('音频服务启动超时。')); }
    }, 20000);

    pyProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/VF_PORT=(\d+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        port = Number(m[1]);
        resolve(port);
      }
    });
    pyProc.stderr.on('data', (c) => console.error('[audio]', c.toString('utf8').trim()));
    pyProc.on('exit', (code) => {
      if (!settled) { settled = true; clearTimeout(timer); reject(new Error('音频服务异常退出：' + code)); }
      if (!quitting) console.error('audio core exited', code);
    });
  });
}

/* ---------------------------------------------------------------- 窗口 */
function createWindow() {
  win = new BrowserWindow({
    width: 1160,
    height: 792,
    minWidth: 1000,
    minHeight: 660,
    show: false,
    frame: false,
    roundedCorners: true,
    backgroundColor: '#080b10',
    title: 'VolumeForge',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.loadURL(`http://127.0.0.1:${port}/`);
  win.once('ready-to-show', () => win.show());

  win.on('closed', () => { win = null; });

  // 外部链接交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });
}

/* ---------------------------------------------------------------- IPC */
ipcMain.on('vf:minimize', () => win && win.minimize());
ipcMain.on('vf:close', () => win && win.close());

ipcMain.handle('vf:save', async (_e, text) => {
  try {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出均衡器配置',
      defaultPath: 'VolumeForge-EQ.txt',
      filters: [{ name: 'Equalizer APO 配置', extensions: ['txt'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    fs.writeFileSync(filePath, text, 'utf8');
    return { ok: true, path: filePath };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

/* ---------------------------------------------------------------- 热键 */
function post(cmd, payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify(Object.assign({ cmd }, payload || {}));
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/cmd', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', () => resolve());
    req.write(body);
    req.end();
  });
}

function getState() {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state' }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (raw += d));
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch (_) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

async function nudge(delta) {
  const s = await getState();
  if (!s || !s.master) return;
  const v = Math.min(1, Math.max(0, s.master.volume + delta));
  await post('setMaster', { value: v });
}

function registerShortcuts() {
  const ok = [];
  try {
    if (globalShortcut.register('Control+Alt+Up', () => nudge(0.02))) ok.push('Ctrl+Alt+↑');
    if (globalShortcut.register('Control+Alt+Down', () => nudge(-0.02))) ok.push('Ctrl+Alt+↓');
    if (globalShortcut.register('Control+Alt+M', async () => {
      const s = await getState();
      if (s && s.master) await post('setMasterMute', { value: !s.master.mute });
    })) ok.push('Ctrl+Alt+M');
  } catch (_) { /* 热键被占用时静默忽略 */ }
  return ok;
}

/* ---------------------------------------------------------------- 生命周期 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      await startServer();
      createWindow();
      registerShortcuts();
    } catch (err) {
      dialog.showErrorBox('VolumeForge 启动失败', String(err && err.message || err));
      app.quit();
    }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0 && port) createWindow(); });
  });

  app.on('window-all-closed', () => app.quit());

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    if (pyProc && !pyProc.killed) {
      try { pyProc.kill(); } catch (_) {}
    }
  });
}
