/* global __dirname, process, Buffer, console, setTimeout, setInterval, clearInterval */
'use strict';

const {
  app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, shell,
} = require('electron');
const { EventEmitter } = require('node:events');
const { spawn, execFile } = require('node:child_process');
const readline = require('node:readline');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_TITLE = 'SAI 离线语音输入';
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WINDOW_STATE_FILE = 'electron-window-state.json';
const BACKEND_EXE = process.platform === 'win32' ? 'SAI.exe' : 'SAI';
const SHORTCUT_LABELS = {
  caps_lock: 'CapsLock', ctrl: 'Ctrl', ctrl_l: '左 Ctrl', ctrl_r: '右 Ctrl',
  alt: 'Alt', alt_l: '左 Alt', alt_r: '右 Alt', shift: 'Shift',
  shift_l: '左 Shift', shift_r: '右 Shift', win: 'Win',
  win_l: '左 Win', win_r: '右 Win', x1: '鼠标侧键 1', x2: '鼠标侧键 2',
  middle: '鼠标中键', space: 'Space',
};

let mainWindow = null;
let tray = null;
let trayImages = {};
let bridge = null;
let quitting = false;
let applicationConfig = null;
let bootstrapState = null;
let activeTask = null;
let currentStatus = '未启动';
let bridgeStderr = '';
let trayRecording = false;
let voiceRecording = false;
let hideAfterStart = false;

function findAssetRoot({
  isPackaged = app.isPackaged,
  resourcesPath = process.resourcesPath,
  execPath = process.execPath,
  projectRoot = PROJECT_ROOT,
} = {}) {
  const executableDir = path.dirname(execPath);
  const candidates = isPackaged ? [
    // electron-packager output / portable zip: resources/assets
    path.join(resourcesPath, 'assets'),
    // installer layout: <app>/gui/SAI Desktop.exe + <app>/assets
    path.join(executableDir, '..', 'assets'),
    path.join(executableDir, 'assets'),
  ] : [path.join(projectRoot, 'assets')];
  const hasIcon = (directory) => {
    try {
      return fs.statSync(path.join(directory, 'icon.ico')).size > 0;
    } catch (_) {
      return false;
    }
  };
  return candidates.find(hasIcon) || path.join(projectRoot, 'assets');
}

const ASSET_ROOT = findAssetRoot();

const backend = {
  processes: new Map(),
  readyFiles: new Map(),
  recordingFiles: new Map(),
  starting: false,
  running: false,
  stopping: false,
  serverPort: null,
  token: 0,
  monitor: null,
  deadline: 0,
};

function broadcast(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function backendSnapshot() {
  return {
    status: currentStatus,
    running: backend.running,
    starting: backend.starting,
    serverPort: backend.serverPort,
    activeTask,
  };
}

function publishBackend() {
  broadcast('backend-state', backendSnapshot());
}

function setStatus(text) {
  text = String(text || '');
  if (currentStatus === text) return;
  currentStatus = text;
  publishBackend();
}

function shortcutLabel(key) {
  if (!key) return '未设置';
  return String(key).split('+').map(
    (part) => SHORTCUT_LABELS[part] || String(part).toUpperCase()).join(' + ');
}

function runningStatusText(config) {
  const shortcuts = (config && config.shortcuts) || [];
  const main = shortcuts.find((item) => item && item.key && !item.paste);
  const paste = shortcuts.find((item) => item && item.key && item.paste);
  if (!main) return '运行中 | 快捷键已就绪';
  let text = `运行中 | ${shortcutLabel(main.key)} 按住录音，松开输入`;
  if (paste && paste.key !== main.key) {
    text += ` | ${shortcutLabel(paste.key)} 粘贴输出`;
  }
  return text;
}

function locatePython() {
  const explicit = process.env.SAI_PYTHON;
  if (explicit) return explicit;
  const candidates = [
    path.join(PROJECT_ROOT, '.venv', 'Scripts', 'python.exe'),
    path.join(PROJECT_ROOT, '.venv', 'bin', 'python'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
}

function resolveBackend() {
  if (process.env.SAI_BACKEND_EXE) {
    const explicit = process.env.SAI_BACKEND_EXE;
    if (!fs.existsSync(explicit)) {
      throw new Error(`SAI_BACKEND_EXE 指向的文件不存在：${explicit}`);
    }
    if (path.basename(explicit).toLowerCase().startsWith('python')) {
      const script = process.env.SAI_BACKEND_SCRIPT ||
        path.join(PROJECT_ROOT, 'sai.py');
      return { command: explicit, prefix: [script], cwd: path.dirname(script) };
    }
    return { command: explicit, prefix: [], cwd: path.dirname(explicit) };
  }
  if (!app.isPackaged) {
    return { command: locatePython(),
      prefix: [path.join(PROJECT_ROOT, 'sai.py')], cwd: PROJECT_ROOT };
  }
  const exeDir = path.dirname(app.getPath('exe'));
  const candidates = [
    path.join(process.resourcesPath, 'backend', BACKEND_EXE),
    path.join(exeDir, 'backend', BACKEND_EXE),
    path.join(exeDir, '..', 'SAI.exe'),
    path.join(exeDir, '..', 'SAI-backend.exe'),
    path.join(exeDir, 'SAI-backend.exe'),
    path.join(process.resourcesPath, BACKEND_EXE),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { command: path.resolve(candidate), prefix: [],
        cwd: path.dirname(path.resolve(candidate)) };
    }
  }
  throw new Error(
    '找不到 Python 后端。打包版需要把 SAI 后端放到 resources/backend 或 SAI.exe 旁；' +
    '开发时请用 SAI_PYTHON 指定 Python，或执行 npm install 前的源码环境。');
}

class PythonBridge extends EventEmitter {
  constructor(spec) {
    super();
    this.spec = spec;
    this.proc = null;
    this.nextId = 0;
    this.pending = new Map();
    this.lines = null;
  }

  start() {
    if (this.proc) return;
    const args = [...this.spec.prefix, '--bridge'];
    const env = {
      ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8',
    };
    this.proc = spawn(this.spec.command, args, {
      cwd: this.spec.cwd || PROJECT_ROOT, env, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.lines = readline.createInterface({ input: this.proc.stdout });
    this.lines.on('line', (line) => this._onLine(line));
    this.proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      bridgeStderr = (bridgeStderr + text).slice(-32000);
      console.error('[desktop-bridge]', text.trimEnd());
    });
    this.proc.on('error', (error) => {
      this._rejectAll(new Error(`无法启动 Python 后端：${error.message}`));
      this.emit('fatal', error);
    });
    this.proc.on('exit', (code, signal) => {
      this.proc = null;
      const error = new Error(
        `Python 后端已退出（${signal || code}）${bridgeStderr ? '：' + bridgeStderr.slice(-1200) : ''}`);
      this._rejectAll(error);
      this.emit('exit', { code, signal, error });
    });
  }

  _rejectAll(error) {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  _onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      console.error('无法解析 Python 桥接响应:', line);
      return;
    }
    if (message.event) {
      this.emit('event', message);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else {
      const error = new Error(message.error || 'Python 后端出错');
      error.code = message.code;
      pending.reject(error);
    }
  }

  call(method, params = {}) {
    if (!this.proc) throw new Error('Python 后端尚未启动');
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  stop() {
    if (this.proc) {
      try { this.proc.stdin.end(); } catch (_) { /* already closed */ }
      try { this.proc.kill(); } catch (_) { /* already gone */ }
      this.proc = null;
    }
    this._rejectAll(new Error('Python 后端已关闭'));
  }
}

function safeReadTail(file, limit = 1900) {
  try {
    const stats = fs.statSync(file);
    const length = Math.min(stats.size, limit);
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, stats.size - length);
      return buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return '';
  }
}

function dataDir() {
  return bootstrapState?.paths?.data_dir || PROJECT_ROOT;
}

function logDir() {
  return path.join(dataDir(), 'logs');
}

function unlinkQuiet(file) {
  try { fs.unlinkSync(file); } catch (_) { /* missing */ }
}

function cleanupOldReadyFiles() {
  try {
    for (const name of fs.readdirSync(logDir())) {
      if (name.startsWith('.ready-') || name.startsWith('.recording-')) {
        unlinkQuiet(path.join(logDir(), name));
      }
    }
  } catch (_) { /* logs not created yet */ }
}

function spawnRole(role, token) {
  const spec = resolveBackend();
  const readyPath = path.join(
    logDir(), `.ready-${role}-${crypto.randomUUID().replace(/-/g, '')}`);
  const recordingPath = path.join(
    logDir(), `.recording-${role}-${crypto.randomUUID().replace(/-/g, '')}`);
  backend.readyFiles.set(role, readyPath);
  backend.recordingFiles.set(role, recordingPath);
  const logPath = path.join(logDir(), `${role}_bootstrap.log`);
  fs.mkdirSync(logDir(), { recursive: true });
  const fd = fs.openSync(logPath, 'w');
  const env = {
    ...process.env,
    SAI_GUI: '1',
    SAI_DATA_DIR: dataDir(),
    SAI_READY_FILE: readyPath,
    SAI_RECORDING_FLAG: recordingPath,
    PYTHONIOENCODING: 'utf-8',
    SAI_SERVER_PORT: String(backend.serverPort || 6016),
  };
  let child;
  try {
    child = spawn(spec.command, [...spec.prefix, `--${role}`], {
      cwd: dataDir(),
      env,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
  } finally {
    fs.closeSync(fd);
  }
  backend.processes.set(role, child);
  child.on('error', (error) => {
    if (token === backend.token && !backend.stopping) {
      void failStartup(`无法拉起 ${role}：${error.message}`);
    }
  });
  child.on('exit', (code, signal) => {
    if (token !== backend.token || backend.stopping) return;
    if (backend.starting || backend.running) {
      void failStartup(`组件退出：${role} 退出码 ${code ?? signal ?? '未知'}`);
    }
  });
}

function killProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    const timer = setTimeout(done, 2500);
    child.once('exit', () => { clearTimeout(timer); done(); });
    try {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 }, () => { /* exit event handles it */ });
        try { child.kill(); } catch (_) { /* fallback */ }
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch (_) {
          try { child.kill('SIGTERM'); } catch (__) { /* already gone */ }
        }
        setTimeout(() => {
          if (child.exitCode === null) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {
              try { child.kill('SIGKILL'); } catch (__) { /* already gone */ }
            }
          }
        }, 1500).unref();
      }
    } catch (_) {
      clearTimeout(timer);
      done();
    }
  });
}

function stopMonitor() {
  if (backend.monitor) {
    clearInterval(backend.monitor);
    backend.monitor = null;
  }
}

async function stopBackend(markStopped = true) {
  hideAfterStart = false;
  backend.token += 1;
  backend.stopping = true;
  stopMonitor();
  const children = [...backend.processes.values()];
  backend.processes.clear();
  await Promise.all(children.map(killProcessTree));
  for (const file of [...backend.readyFiles.values(),
    ...backend.recordingFiles.values()]) unlinkQuiet(file);
  backend.readyFiles.clear();
  backend.recordingFiles.clear();
  const wasActive = backend.starting || backend.running;
  backend.starting = false;
  backend.running = false;
  backend.stopping = false;
  backend.serverPort = null;
  setTrayRecording(false);
  voiceRecording = false;
  if (bridge) {
    try { bridge.call('voice_capture_stop').catch(() => {}); }
    catch (_) { /* bridge may already be shutting down */ }
  }
  if (markStopped) {
    setStatus(wasActive || currentStatus === '启动失败' ? '已停止' : '未启动');
  }
  publishBackend();
}

function readAsrError() {
  const errorPath = path.join(logDir(), 'asr-error.json');
  if (!fs.existsSync(errorPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(errorPath, 'utf8'));
    unlinkQuiet(errorPath);
    if (data && data.error) return String(data.error);
  } catch (_) { /* malformed */ }
  unlinkQuiet(errorPath);
  return null;
}

function collectStartupDetails(reason) {
  const details = [reason];
  for (const name of ['server_bootstrap.log', 'server_latest.log',
    'client_bootstrap.log', 'client_latest.log']) {
    const tail = safeReadTail(path.join(logDir(), name));
    if (tail) details.push(`${name}:\n${tail}`);
  }
  return details.join('\n\n');
}

async function failStartup(reason) {
  hideAfterStart = false;
  const details = collectStartupDetails(reason);
  await stopBackend(false);
  setStatus('启动失败');
  publishBackend();
  broadcast('startup-error', { message: reason, details });
}

function pollChildren() {
  if (!backend.processes.size) return;
  const token = backend.token;
  const specificError = readAsrError();
  if (specificError) {
    void failStartup(`${specificError}（${backend.starting ? '启动中' : '运行中'}）`);
    return;
  }
  for (const [role, child] of backend.processes) {
    if (child.exitCode !== null) {
      if (token === backend.token && !backend.stopping) {
        void failStartup(`组件退出：${role} 退出码 ${child.exitCode}`);
      }
      return;
    }
  }
  if (backend.starting) {
    if (Date.now() > backend.deadline) {
      void failStartup('启动超时，请查看日志。');
      return;
    }
    const serverReady = backend.readyFiles.get('server');
    if (serverReady && fs.existsSync(serverReady) && !backend.processes.has('client')) {
      setStatus('模型已就绪，正在打开麦克风...');
      try {
        spawnRole('client', backend.token);
      } catch (error) {
        void failStartup(String(error.message || error));
        return;
      }
    }
    const clientReady = backend.readyFiles.get('client');
    if (clientReady && fs.existsSync(clientReady)) {
      backend.starting = false;
      backend.running = true;
      setStatus(runningStatusText(applicationConfig));
      for (const file of backend.readyFiles.values()) unlinkQuiet(file);
      if (hideAfterStart) {
        hideAfterStart = false;
        hideWindowToTray();
      }
    }
  }
  refreshTrayRecording();
}

function startMonitor() {
  stopMonitor();
  backend.monitor = setInterval(pollChildren, 400);
}

function setTrayRecording(recording) {
  recording = Boolean(recording);
  if (recording === trayRecording) return;
  trayRecording = recording;
  if (!tray) return;
  try {
    tray.setImage(trayImages[recording] || trayImages[false]);
    tray.setToolTip(recording ? `${APP_TITLE} · 正在录音` : APP_TITLE);
  } catch (_) { /* tray may be gone */ }
}

function refreshTrayRecording() {
  const flag = backend.recordingFiles.get('client');
  setTrayRecording(voiceRecording || Boolean(flag && fs.existsSync(flag)));
}

async function startBackend() {
  if (backend.starting) return { ok: false, message: '正在启动中，请稍候。' };
  if (activeTask) return { ok: false, message: '请等待模型下载或运行库修复结束。' };
  if (!applicationConfig) return { ok: false, message: '配置尚未加载。' };
  let validation;
  try {
    validation = await bridge.call('validate_start', {
      model_type: applicationConfig.model_type,
      qwen_quantization: applicationConfig.qwen_quantization,
    });
  } catch (error) {
    return { ok: false, message: error.message };
  }
  if (!validation || !validation.ok) return validation || { ok: false };
  try {
    if (backend.running) await stopBackend(false);
    cleanupOldReadyFiles();
    unlinkQuiet(path.join(logDir(), 'asr-error.json'));
    const basePort = Number(process.env.SAI_SERVER_PORT) || 6016;
    const port = await bridge.call('pick_port', { base_port: basePort, attempts: 20 });
    if (!port) {
      return { ok: false, kind: 'port',
        message: `端口 ${basePort} 到 ${basePort + 20} 都被占用，服务端无法启动。` };
    }
    backend.token += 1;
    backend.starting = true;
    backend.running = false;
    backend.serverPort = port;
    const token = backend.token;
    setStatus(port === basePort ? '正在加载模型...' :
      `端口 ${basePort} 被占用，改用 ${port}，正在加载模型...`);
    backend.deadline = Date.now() + 180000;
    spawnRole('server', token);
    hideAfterStart = true;
    startMonitor();
    publishBackend();
    return { ok: true, port };
  } catch (error) {
    if (backend.starting) {
      backend.starting = false;
      backend.running = false;
      stopMonitor();
      publishBackend();
    }
    return { ok: false, message: error.message };
  }
}

function loadWindowState() {
  try {
    const state = JSON.parse(fs.readFileSync(
      path.join(app.getPath('userData'), WINDOW_STATE_FILE), 'utf8'));
    if (state && Number.isFinite(state.width) && state.width >= 760 &&
        Number.isFinite(state.height) && state.height >= 560) {
      return state;
    }
  } catch (_) { /* first run */ }
  return null;
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  const bounds = mainWindow.getNormalBounds();
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), WINDOW_STATE_FILE),
      JSON.stringify(bounds));
  } catch (_) { /* not critical */ }
}

function iconPath(recording = false) {
  const ext = process.platform === 'win32' ? '.ico' : '.png';
  const name = recording ? 'icon-recording' : 'icon';
  return path.join(ASSET_ROOT, name + ext);
}

function createWindow() {
  const saved = loadWindowState();
  mainWindow = new BrowserWindow({
    width: saved?.width || 1080,
    height: saved?.height || 820,
    x: saved?.x, y: saved?.y,
    minWidth: 760,
    minHeight: 600,
    show: false,
    title: APP_TITLE,
    backgroundColor: '#ECECEC',
    autoHideMenuBar: true,
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  Menu.setApplicationMenu(null);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    void handleWindowClose();
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function trayAvailable() {
  return Boolean(tray && !(
    typeof tray.isDestroyed === 'function' && tray.isDestroyed()));
}

function hideWindowToTray() {
  if (!mainWindow || mainWindow.isDestroyed() || !trayAvailable()) return false;
  mainWindow.hide();
  return true;
}

async function handleWindowClose() {
  let action = applicationConfig?.close_behavior || 'ask';
  if (action === 'ask') {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: '关闭 SAI',
      message: '关闭窗口时：',
      buttons: ['最小化到托盘，继续运行', '直接关闭程序', '取消'],
      defaultId: 0,
      cancelId: 2,
      checkboxLabel: '记住我的选择',
      checkboxChecked: false,
      noLink: true,
    });
    if (result.response === 2) return;
    action = result.response === 0 ? 'tray' : 'exit';
    if (result.checkboxChecked) {
      try {
        applicationConfig.close_behavior = action;
        applicationConfig = await bridge.call('save_config', {
          config: { ...applicationConfig, close_behavior: action },
        });
        broadcast('config-updated', applicationConfig);
      } catch (error) {
        dialog.showErrorBox('保存关闭方式失败', String(error.message || error));
      }
    }
  }
  if (action === 'tray') {
    if (hideWindowToTray()) return;
    const unavailable = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '无法最小化到托盘',
      message: '托盘图标当前不可用，无法在后台继续运行。',
      detail: `未找到可读取的托盘图标：${iconPath(false)}`,
      buttons: ['直接关闭程序', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (unavailable.response !== 0) return;
  }
  quitting = true;
  await stopBackend(false);
  app.quit();
}

function createTray() {
  try {
    const idleImage = nativeImage.createFromPath(iconPath(false));
    if (idleImage.isEmpty()) {
      throw new Error(`托盘图标文件缺失或无法读取：${iconPath(false)}`);
    }
    const recordingImage = nativeImage.createFromPath(iconPath(true));
    trayImages = {
      false: idleImage,
      true: recordingImage.isEmpty() ? idleImage : recordingImage,
    };
    tray = new Tray(trayImages.false);
    tray.setToolTip(APP_TITLE);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开设置', click: () => showWindow() },
      { label: '打开数据目录', click: () => shell.openPath(dataDir()) },
      { type: 'separator' },
      { label: '退出', click: () => { void quitApplication(); } },
    ]));
    tray.on('click', () => showWindow());
    tray.on('double-click', () => showWindow());
  } catch (error) {
    if (tray) {
      try { tray.destroy(); } catch (_) { /* partially created */ }
    }
    tray = null;
    trayImages = {};
    console.error('无法创建托盘图标:', error);
  }
}

function showWindow() {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function quitApplication() {
  quitting = true;
  await stopBackend(false);
  app.quit();
}

function registerIpc() {
  ipcMain.handle('bridge:call', (_event, method, params) => (
    bridge.call(method, params || {})));
  ipcMain.handle('app:bootstrap', () => bootstrapState);
  ipcMain.handle('app:backend-state', () => backendSnapshot());
  ipcMain.handle('app:save-config', async (_event, config) => {
    const saved = await bridge.call('save_config', { config });
    applicationConfig = saved;
    return saved;
  });
  ipcMain.handle('backend:start', () => startBackend());
  ipcMain.handle('backend:stop', async () => {
    await stopBackend(true);
    return backendSnapshot();
  });
  ipcMain.handle('dialog:message', async (_event, options) => {
    const result = await dialog.showMessageBox(mainWindow, {
      type: options.type || 'info',
      title: options.title || APP_TITLE,
      message: options.message || '',
      detail: options.detail || '',
      buttons: options.buttons?.length ? options.buttons : ['确定'],
      defaultId: options.defaultId ?? 0,
      cancelId: options.cancelId,
      noLink: true,
    });
    return { response: result.response, checkboxChecked: result.checkboxChecked };
  });
  ipcMain.handle('dialog:choose-directory', async (_event, defaultPath) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 SAI 数据目录',
      defaultPath: defaultPath || dataDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('shell:open-folder', async (_event, kind) => {
    if (kind === 'audio') {
      try {
        const folder = await bridge.call('audio_folder');
        if (folder) return shell.openPath(folder);
      } catch (_) { /* fall back below */ }
    }
    const target = kind === 'data' ? dataDir() : String(kind || dataDir());
    return shell.openPath(target);
  });
  ipcMain.handle('shell:show-item', (_event, target) => {
    if (target && fs.existsSync(target)) shell.showItemInFolder(String(target));
    return true;
  });
  ipcMain.handle('shell:open-external', (_event, url) => {
    if (/^https?:\/\//i.test(String(url))) return shell.openExternal(url);
    return false;
  });
  ipcMain.handle('app:change-data-dir', async (_event, payload) => {
    await stopBackend(false);
    try {
      const result = await bridge.call('change_data_dir', {
        target: payload.target, move: Boolean(payload.move),
      });
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });
  ipcMain.handle('app:relaunch', () => {
    app.relaunch();
    quitting = true;
    app.exit(0);
  });
  ipcMain.handle('app:window-show', () => { showWindow(); });
  ipcMain.handle('update:install', async (_event, installer) => {
    if (!installer || !fs.existsSync(installer)) {
      return { ok: false, message: '安装包不存在。' };
    }
    fs.mkdirSync(logDir(), { recursive: true });
    let prepared;
    try {
      prepared = await bridge.call('update_prepare_install', {
        installer,
        app_exe: app.getPath('exe'),
        log_file: path.join(logDir(), 'update-install.log'),
      });
    } catch (error) {
      return { ok: false, message: error.message };
    }
    await stopBackend(false);
    quitting = true;
    try {
      const child = spawn('cmd.exe', ['/c', prepared.script], {
        cwd: path.dirname(prepared.script), stdio: 'ignore',
        windowsHide: true, detached: true,
      });
      child.unref();
    } catch (error) {
      quitting = false;
      return { ok: false, message: error.message };
    }
    app.quit();
    return { ok: true };
  });
}

function handleBridgeEvent(message) {
  if (message.task && ['task_progress', 'task_done', 'task_error'].includes(message.event)) {
    activeTask = message.event === 'task_progress' ? message.task : null;
  }
  if (message.event === 'voice_recording') {
    voiceRecording = Boolean(message.active);
    refreshTrayRecording();
  }
  broadcast('task-event', message);
  if (message.event === 'task_progress') publishBackend();
}

async function init() {
  if (process.platform === 'win32') app.setAppUserModelId('com.sai.desktop');
  registerIpc();
  let spec;
  try {
    spec = resolveBackend();
  } catch (error) {
    dialog.showErrorBox('SAI 启动失败', error.message);
    app.quit();
    return;
  }
  bridge = new PythonBridge(spec);
  bridge.on('event', handleBridgeEvent);
  bridge.on('exit', ({ error }) => {
    if (quitting) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      broadcast('bridge-exit', { message: error.message });
    }
  });
  try {
    bridge.start();
    bootstrapState = await bridge.call('bootstrap');
    applicationConfig = bootstrapState.config;
  } catch (error) {
    dialog.showErrorBox('SAI 启动失败', String(error.message || error));
    app.quit();
    return;
  }
  createWindow();
  createTray();
  setStatus('未启动');
  if (applicationConfig.auto_check_update) {
    setTimeout(async () => {
      try {
        const info = await bridge.call('check_update');
        if (info && info.found) broadcast('update-available', info);
      } catch (_) { /* 静默，自动检查失败不打扰 */ }
    }, 4500);
  }
}

if (process.env.SAI_DESKTOP_TEST === '1') {
  // 无窗口 Node 测试入口：只导出函数与可替换的模块状态，不注册 Electron 生命周期。
  module.exports = {
    backend,
    state: {
      get mainWindow() { return mainWindow; },
      set mainWindow(value) { mainWindow = value; },
      get tray() { return tray; },
      set tray(value) { tray = value; },
      get trayImages() { return trayImages; },
      set trayImages(value) { trayImages = value; },
      get bridge() { return bridge; },
      set bridge(value) { bridge = value; },
      get quitting() { return quitting; },
      set quitting(value) { quitting = value; },
      get applicationConfig() { return applicationConfig; },
      set applicationConfig(value) { applicationConfig = value; },
      get bootstrapState() { return bootstrapState; },
      set bootstrapState(value) { bootstrapState = value; },
      get currentStatus() { return currentStatus; },
      set currentStatus(value) { currentStatus = value; },
      get hideAfterStart() { return hideAfterStart; },
      set hideAfterStart(value) { hideAfterStart = value; },
      get trayRecording() { return trayRecording; },
      set trayRecording(value) { trayRecording = value; },
      get voiceRecording() { return voiceRecording; },
      set voiceRecording(value) { voiceRecording = value; },
    },
    findAssetRoot,
    createTray,
    handleWindowClose,
    hideWindowToTray,
    pollChildren,
    startBackend,
    stopBackend,
    stopMonitor,
  };
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(init);
  app.on('activate', () => {
    if (!mainWindow) createWindow();
    showWindow();
  });
  app.on('window-all-closed', () => { app.quit(); });
  app.on('before-quit', () => {
    quitting = true;
    stopBackend(false).catch(() => {});
    if (bridge) bridge.stop();
    if (tray) {
      try { tray.destroy(); } catch (_) { /* gone */ }
    }
  });
}
