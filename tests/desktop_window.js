'use strict';

// Electron 主进程不启动真实窗口的回归测试：托盘资源定位、启动成功自动隐藏、
// 未启动识别服务时关闭窗口仍遵守“最小化到托盘”。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const actualLoad = Module._load;
const calls = { quit: 0, messages: [], dialogs: [] };
const fakeTrace = { spawns: [], trays: [] };
let emptyImages = false;
const dialog = {
  showMessageBox: async (_window, options) => {
    calls.messages.push(options);
    return calls.dialogs.shift() || { response: 1, checkboxChecked: false };
  },
  showErrorBox: (...args) => { calls.errors.push(args); },
};
calls.errors = [];

class FakeTray extends EventEmitter {
  constructor(image) {
    super();
    this.image = image;
    this.tooltip = '';
    this.menu = null;
    this.destroyed = false;
    fakeTrace.trays.push(this);
  }
  setImage(image) { this.image = image; }
  setToolTip(text) { this.tooltip = text; }
  setContextMenu(menu) { this.menu = menu; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.hideCount = 0;
    this.sent = [];
    this.destroyed = false;
    this.webContents = { send: (...args) => this.sent.push(args) };
  }
  hide() { this.hideCount += 1; }
  show() {}
  focus() {}
  restore() {}
  isMinimized() { return false; }
  isDestroyed() { return this.destroyed; }
  setMenuBarVisibility() {}
  loadFile() {}
  getNormalBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
}

const electron = {
  app: {
    isPackaged: false,
    on() {},
    quit() { calls.quit += 1; },
    exit() {},
    whenReady: () => ({ then() {} }),
    setAppUserModelId() {},
    getPath: () => os.tmpdir(),
  },
  BrowserWindow: FakeWindow,
  Tray: FakeTray,
  Menu: {
    buildFromTemplate: (template) => template,
    setApplicationMenu() {},
  },
  nativeImage: {
    createFromPath(file) {
      let valid = false;
      try { valid = fs.statSync(file).size > 0; } catch (_) { /* missing */ }
      return { file, isEmpty: () => !valid || emptyImages };
    },
  },
  ipcMain: { handle() {} },
  dialog,
  shell: { openPath() {}, showItemInFolder() {}, openExternal() {} },
};

class FakeChild extends EventEmitter {
  constructor(command, args) {
    super();
    this.command = command;
    this.args = args;
    this.pid = 40000 + fakeTrace.spawns.length;
    this.exitCode = null;
    this.stdin = { write() {}, end() {} };
  }
  kill() {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }
}

const spawned = [];
childProcess.spawn = (command, args) => {
  const child = new FakeChild(command, args);
  spawned.push(child);
  fakeTrace.spawns.push(child);
  return child;
};
childProcess.execFile = (_file, _args, options, callback) => {
  const done = typeof options === 'function' ? options : callback;
  if (done) done(null, '', '');
};

Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return electron;
  return actualLoad.call(this, request, parent, isMain);
};
process.env.SAI_DESKTOP_TEST = '1';
const main = require(path.join(ROOT, 'desktop', 'main.js'));

function resetState() {
  main.stopMonitor();
  const state = main.state;
  state.mainWindow = null;
  state.tray = null;
  state.trayImages = {};
  state.bridge = null;
  state.quitting = false;
  state.applicationConfig = null;
  state.bootstrapState = null;
  state.currentStatus = '未启动';
  state.hideAfterStart = false;
  state.trayRecording = false;
  state.voiceRecording = false;
  const backend = main.backend;
  backend.processes.clear();
  backend.readyFiles.clear();
  backend.recordingFiles.clear();
  Object.assign(backend, {
    starting: false, running: false, stopping: false,
    serverPort: null, token: 0, monitor: null, deadline: 0,
  });
  calls.quit = 0;
  calls.messages = [];
  calls.dialogs = [];
  calls.errors = [];
  fakeTrace.spawns.length = 0;
  fakeTrace.trays.length = 0;
  spawned.length = 0;
  emptyImages = false;
}

function writeIcon(directory) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'icon.ico'), 'not empty');
}

test.beforeEach(resetState);
test.afterEach(resetState);

test('findAssetRoot 在安装版 resources/assets 被清空时回退到程序根目录的 assets', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sai-asset-root-'));
  try {
    const appRoot = path.join(temp, 'app');
    const resources = path.join(appRoot, 'gui', 'resources');
    const executable = path.join(appRoot, 'gui', 'SAI Desktop.exe');
    fs.mkdirSync(path.join(resources, 'assets'), { recursive: true });
    writeIcon(path.join(appRoot, 'assets'));
    assert.equal(
      path.resolve(main.findAssetRoot({
        isPackaged: true, resourcesPath: resources, execPath: executable,
        projectRoot: path.join(temp, 'missing-project-root'),
      })),
      path.resolve(path.join(appRoot, 'assets')),
    );

    writeIcon(path.join(resources, 'assets'));
    assert.equal(
      path.resolve(main.findAssetRoot({
        isPackaged: true, resourcesPath: resources, execPath: executable,
        projectRoot: path.join(temp, 'missing-project-root'),
      })),
      path.resolve(path.join(resources, 'assets')),
    );
    assert.equal(
      path.resolve(main.findAssetRoot({
        isPackaged: false, resourcesPath: resources, execPath: executable,
        projectRoot: appRoot,
      })),
      path.resolve(path.join(appRoot, 'assets')),
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('安装包显式收录 Electron 的托盘图标（不被根 assets 排除规则连带过滤）', () => {
  const script = fs.readFileSync(path.join(ROOT, 'installer', 'SAI.iss'), 'utf8');
  for (const name of ['icon.ico', 'icon-recording.ico']) {
    assert.ok(script.includes(
      `Source: "{#SourceDir}\\gui\\resources\\assets\\${name}"; ` +
      'DestDir: "{app}\\gui\\resources\\assets"'),
    `${name} 必须由安装包显式复制到 gui/resources/assets`);
  }
});

test('createTray 用非空图标创建托盘，图标缺失时不留下假托盘', () => {
  main.createTray();
  assert.equal(fakeTrace.trays.length, 1);
  const created = main.state.tray;
  assert.equal(created.tooltip, 'SAI 离线语音输入');
  assert.equal(main.state.trayImages.false.isEmpty(), false);
  assert.equal(main.state.trayImages.true.isEmpty(), false);
  assert.ok(Array.isArray(created.menu));
  assert.deepEqual(created.menu.map((item) => item.label || item.type),
    ['打开设置', '打开数据目录', 'separator', '退出']);

  resetState();
  emptyImages = true;
  const originalError = console.error;
  console.error = () => {};
  try {
    main.createTray();
  } finally {
    console.error = originalError;
  }
  assert.equal(main.state.tray, null);
  assert.deepEqual(main.state.trayImages, {});
});

test('未启动识别时选择关闭最小化到托盘：只 hide，不退出应用', async () => {
  const window = new FakeWindow();
  main.state.mainWindow = window;
  main.state.tray = new FakeTray({ isEmpty: () => false });
  main.state.applicationConfig = { close_behavior: 'tray' };

  await main.handleWindowClose();

  assert.equal(window.hideCount, 1);
  assert.equal(calls.quit, 0);
  assert.equal(main.state.quitting, false);
  assert.equal(calls.messages.length, 0);
});

test('未启动识别时每次询问：选托盘同样隐藏窗口', async () => {
  const window = new FakeWindow();
  main.state.mainWindow = window;
  main.state.tray = new FakeTray({ isEmpty: () => false });
  main.state.applicationConfig = { close_behavior: 'ask' };
  calls.dialogs.push({ response: 0, checkboxChecked: false });

  await main.handleWindowClose();

  assert.equal(calls.messages.length, 1);
  assert.equal(calls.messages[0].title, '关闭 SAI');
  assert.equal(calls.messages[0].buttons[0], '最小化到托盘，继续运行');
  assert.equal(window.hideCount, 1);
  assert.equal(calls.quit, 0);
});

test('托盘不可用时不把窗口藏到无法恢复的位置', async () => {
  const window = new FakeWindow();
  main.state.mainWindow = window;
  main.state.applicationConfig = { close_behavior: 'tray' };
  calls.dialogs.push({ response: 1 });

  await main.handleWindowClose();

  assert.equal(window.hideCount, 0);
  assert.equal(calls.quit, 0);
  assert.equal(calls.messages.length, 1);
  assert.equal(calls.messages[0].title, '无法最小化到托盘');
});

test('明确退出时停止后端并退出', async () => {
  const window = new FakeWindow();
  main.state.mainWindow = window;
  main.state.applicationConfig = { close_behavior: 'exit' };

  await main.handleWindowClose();

  assert.equal(window.hideCount, 0);
  assert.equal(calls.quit, 1);
  assert.equal(main.state.quitting, true);
  assert.equal(main.backend.running, false);
});

test('保存并启动成功后窗口自动隐藏到托盘，只隐藏一次', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sai-start-hide-'));
  try {
    fs.mkdirSync(path.join(temp, 'logs'), { recursive: true });
    const bridgeCalls = [];
    main.state.bridge = {
      async call(method) {
        bridgeCalls.push(method);
        if (method === 'validate_start') return { ok: true };
        if (method === 'pick_port') return 6016;
        return null;
      },
    };
    main.state.bootstrapState = { paths: { data_dir: temp }, config: {} };
    main.state.applicationConfig = {
      model_type: 'fun_asr_nano', qwen_quantization: 'q5_k', shortcuts: [],
    };
    main.state.tray = new FakeTray({ isEmpty: () => false });
    const window = new FakeWindow();
    main.state.mainWindow = window;

    const started = await main.startBackend();
    main.stopMonitor();
    assert.equal(started.ok, true);
    assert.equal(main.state.hideAfterStart, true);
    assert.equal(window.hideCount, 0);
    assert.ok(bridgeCalls.includes('pick_port'));

    fs.writeFileSync(main.backend.readyFiles.get('server'), 'ready');
    main.pollChildren();
    assert.equal(main.backend.running, false);
    assert.equal(main.state.hideAfterStart, true);
    assert.equal(window.hideCount, 0);
    // 模拟模型载入完成，开始拉起客户端。
    assert.ok(main.backend.readyFiles.has('client'));
    fs.writeFileSync(main.backend.readyFiles.get('client'), 'ready');
    main.pollChildren();
    assert.equal(main.backend.running, true);
    assert.equal(main.state.hideAfterStart, false);
    assert.equal(window.hideCount, 1);

    // 再次轮询状态不应重复隐藏。
    main.pollChildren();
    assert.equal(window.hideCount, 1);
    await main.stopBackend(true);
    assert.equal(main.backend.running, false);
  } finally {
    main.stopMonitor();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('启动校验失败不会触发自动隐藏', async () => {
  main.state.bridge = {
    async call(method) {
      if (method === 'validate_start') return { ok: false, message: '缺少模型' };
      return null;
    },
  };
  main.state.applicationConfig = {
    model_type: 'fun_asr_nano', qwen_quantization: 'q5_k', shortcuts: [],
  };
  const window = new FakeWindow();
  main.state.mainWindow = window;
  main.state.tray = new FakeTray({ isEmpty: () => false });

  const started = await main.startBackend();

  assert.equal(started.ok, false);
  assert.equal(main.state.hideAfterStart, false);
  assert.equal(window.hideCount, 0);
});

test('开关的隐藏 input 以 .switch 为定位包含块，避免撑出页面外层滚动条', () => {
  const css = fs.readFileSync(
    path.join(ROOT, 'desktop', 'renderer', 'styles.css'), 'utf8');
  const switchRule = css.match(/(?:^|\n)\.switch\s*\{([^}]*)\}/);
  const inputRule = css.match(/\.switch input\s*\{([^}]*)\}/);
  const documentRule = css.match(/html,\s*body\s*\{([^}]*)\}/);
  assert.ok(switchRule, '缺少 .switch 样式');
  assert.match(switchRule[1], /position:\s*relative/,
    '.switch 必须是绝对定位 input 的包含块');
  assert.ok(inputRule, '缺少 .switch input 样式');
  assert.match(inputRule[1], /position:\s*absolute/);
  assert.match(inputRule[1], /inset:\s*0/);
  assert.match(inputRule[1], /width:\s*100%/);
  assert.match(inputRule[1], /height:\s*100%/);
  assert.ok(documentRule, '缺少 html/body 样式');
  assert.match(documentRule[1], /overflow:\s*hidden/,
    '根节点不应出现第二个滚动条');
});
