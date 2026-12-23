'use strict';

const $ = (id) => document.getElementById(id);
const PAGE_META = {
  home: ['常规设置', '识别模型、录音与输出选项'],
  api: ['语音 API', '远程识别服务连接'],
  hardware: ['设备检测', '检测本机硬件并应用推荐配置'],
  hotwords: ['热词与替换', '热词、别名与正则替换规则'],
};
const SHORTCUT_LABELS = {
  caps_lock: 'CapsLock', ctrl: 'Ctrl', ctrl_l: '左 Ctrl', ctrl_r: '右 Ctrl',
  alt: 'Alt', alt_l: '左 Alt', alt_r: '右 Alt', shift: 'Shift',
  shift_l: '左 Shift', shift_r: '右 Shift', win: 'Win',
  win_l: '左 Win', win_r: '右 Win', x1: '鼠标侧键 1', x2: '鼠标侧键 2',
  middle: '鼠标中键', space: 'Space',
};
const CHORD_ORDER = ['ctrl_l', 'ctrl_r', 'alt_l', 'alt_r', 'shift_l', 'shift_r',
  'win_l', 'win_r', 'ctrl', 'alt', 'shift', 'win'];
const CHECKBOXES = {
  'llm-use-gpu': 'llm_use_gpu',
  'auto-check-update': 'auto_check_update',
  'voice-phrase': 'voice_phrase',
  'save-audio': 'save_audio',
  'keep-mic-open': 'keep_microphone_open',
  'api-allow-http': 'asr_api_allow_http',
};

const state = {
  bootstrap: null,
  config: null,
  devices: [],
  modelStatus: null,
  runtimeStatus: null,
  hardware: null,
  activeTask: null,
  page: 'home',
  hotTab: 'simple',
  hot: { loaded: false, files: {}, originals: {}, ruleRows: [], ruleSelected: null },
  voice: { items: [], selectedId: null, pending: false, pendingInfo: null,
    mode: null, recording: false, deviceLoaded: false },
  updateInfo: null,
  capturing: null,
  capturePressed: new Set(),
  backend: { status: '未启动', running: false, starting: false, activeTask: null },
};

let toastTimer = null;
let modelRefreshSerial = 0;
let modelRefreshTimer = null;
let modalResolve = null;

function cleanError(error) {
  let text = String(error?.message || error || '未知错误');
  text = text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
  return text;
}

function showToast(text, tone = '', duration = 3600) {
  const toast = $('toast');
  toast.textContent = text;
  toast.className = `toast ${tone}`;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, duration);
}

function modalChoice({ title, body = '', buttons = [{ label: '确定', value: 'ok', primary: true }],
  cancelValue = null }) {
  const dialog = $('modal');
  if (dialog.open) {
    if (modalResolve) modalResolve('close');
    else dialog.close();
  }
  $('modal-title').textContent = title;
  $('modal-body').textContent = body;
  const actions = $('modal-actions');
  actions.innerHTML = '';
  return new Promise((resolve) => {
    let answered = false;
    const finish = (value) => {
      if (answered) return;
      answered = true;
      if (modalResolve === finish) modalResolve = null;
      if (dialog.open) dialog.close();
      resolve(value);
    };
    modalResolve = finish;
    for (const item of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `btn ${item.primary ? 'primary' : ''} ${item.danger ? 'danger' : ''}`;
      button.textContent = item.label;
      button.addEventListener('click', () => finish(item.value));
      actions.appendChild(button);
    }
    dialog.oncancel = (event) => {
      event.preventDefault();
      finish(cancelValue ?? buttons[buttons.length - 1]?.value ?? 'close');
    };
    dialog.onclose = () => {
      finish(cancelValue ?? buttons[buttons.length - 1]?.value ?? 'close');
    };
    dialog.showModal();
  });
}

async function showError(title, error) {
  const text = typeof error === 'string' ? error : cleanError(error);
  return modalChoice({ title, body: text, buttons: [{ label: '关闭', value: 'close', primary: true }] });
}

function shortcutLabel(key) {
  if (!key) return '未设置';
  return String(key).split('+').map(
    (part) => SHORTCUT_LABELS[part] || String(part).toUpperCase()).join(' + ');
}

function setSelectValue(select, value) {
  value = String(value ?? '');
  if (![...select.options].some((option) => option.value === value)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value || '(空)';
    select.appendChild(option);
  }
  select.value = value;
}

function fillStaticFields() {
  const boot = state.bootstrap;
  const config = state.config;
  $('app-version').textContent = `v${boot.version}`;
  $('current-version').textContent = boot.version;
  $('data-dir-text').textContent = boot.paths.data_dir;

  const modelSelect = $('model-type');
  modelSelect.innerHTML = '';
  for (const item of boot.model_choices) {
    const option = document.createElement('option');
    option.value = item.key;
    option.textContent = item.label;
    modelSelect.appendChild(option);
  }
  setSelectValue(modelSelect, config.model_type);
  setSelectValue($('qwen-quantization'), config.qwen_quantization || 'q5_k');
  setSelectValue($('onnx-provider'), config.onnx_provider || 'AUTO');
  setSelectValue($('language'), config.language || 'auto');
  $('threshold').value = config.threshold ?? 0.3;
  $('context').value = config.context || '';
  $('audio-keep-days').value = config.audio_keep_days ?? 3;
  for (const [id, key] of Object.entries(CHECKBOXES)) {
    $(id).checked = Boolean(config[key]);
  }
  setSelectValue($('close-behavior'), config.close_behavior || 'ask');
  $('api-base-url').value = config.asr_api_base_url || '';
  $('api-model').value = config.asr_api_model || '';
  $('api-key').value = config.asr_api_key || '';
  $('api-timeout').value = config.asr_api_timeout ?? 60;
  state.devices = boot.audio_devices || [];
  populateAudioDevices(config.audio_device);
  updateShortcutButtons();
}

function syncFormFromConfig() {
  const config = state.config;
  setSelectValue($('model-type'), config.model_type);
  setSelectValue($('qwen-quantization'), config.qwen_quantization || 'q5_k');
  $('qwen-quantization').disabled = config.model_type !== 'qwen_asr';
  setSelectValue($('onnx-provider'), config.onnx_provider || 'AUTO');
  setSelectValue($('language'), config.language || 'auto');
  $('threshold').value = config.threshold ?? 0.3;
  $('context').value = config.context || '';
  $('audio-keep-days').value = config.audio_keep_days ?? 3;
  for (const [id, key] of Object.entries(CHECKBOXES)) $(id).checked = Boolean(config[key]);
  setSelectValue($('close-behavior'), config.close_behavior || 'ask');
  $('api-base-url').value = config.asr_api_base_url || '';
  $('api-model').value = config.asr_api_model || '';
  $('api-key').value = config.asr_api_key || '';
  $('api-timeout').value = config.asr_api_timeout ?? 60;
  populateAudioDevices(config.audio_device);
  updateShortcutButtons();
}

function populateAudioDevices(selected) {
  const select = $('audio-device');
  select.innerHTML = '';
  state.devices.forEach((item, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = item.label;
    select.appendChild(option);
  });
  const wanted = JSON.stringify(selected ?? null);
  let index = state.devices.findIndex(
    (item) => JSON.stringify(item.device ?? null) === wanted);
  if (index < 0) {
    if (selected) {
      state.devices.push({ label: '已保存但当前不可用的设备', device: selected });
      index = state.devices.length - 1;
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = state.devices[index].label;
      select.appendChild(option);
    } else {
      index = 0;
    }
  }
  select.value = String(Math.max(0, index));
}

function collectConfig() {
  const config = JSON.parse(JSON.stringify(state.config));
  config.model_type = $('model-type').value;
  config.qwen_quantization = $('qwen-quantization').value;
  config.onnx_provider = $('onnx-provider').value;
  config.language = $('language').value;
  const threshold = Number($('threshold').value);
  if ($('threshold').value.trim() === '' || !Number.isFinite(threshold) || threshold < 0) {
    throw new Error('快捷键阈值必须是非负数。');
  }
  config.threshold = threshold;
  config.context = $('context').value;
  config.audio_keep_days = Number($('audio-keep-days').value || 0);
  config.audio_device = state.devices[Number($('audio-device').value)]?.device ?? null;
  for (const [id, key] of Object.entries(CHECKBOXES)) config[key] = $(id).checked;
  config.close_behavior = $('close-behavior').value;
  config.asr_api_base_url = $('api-base-url').value.trim();
  config.asr_api_model = $('api-model').value.trim();
  config.asr_api_key = $('api-key').value;
  const timeout = Number($('api-timeout').value);
  config.asr_api_timeout = Number.isFinite(timeout) && timeout > 0 ? timeout : 60;
  return config;
}

function updateShortcutButtons() {
  const shortcuts = state.config?.shortcuts || [];
  const main = shortcuts.find((item) => item.key && !item.paste);
  const paste = shortcuts.find((item) => item.key && item.paste);
  $('shortcut-main').textContent = main ? shortcutLabel(main.key) : '未设置';
  $('shortcut-paste').textContent = paste ? shortcutLabel(paste.key) : '未设置';
  $('clear-paste-shortcut').disabled = !paste;
}

function setShortcut(kind, key, type = 'keyboard') {
  const shortcuts = JSON.parse(JSON.stringify(state.config.shortcuts || []));
  const mainIndex = shortcuts.findIndex((item) => item.key && !item.paste);
  const pasteIndex = shortcuts.findIndex((item) => item.key && item.paste);
  if (kind === 'main') {
    const entry = {
      ...(mainIndex >= 0 ? shortcuts[mainIndex] : {}),
      key, type, enabled: true, suppress: true, hold_mode: true,
    };
    delete entry.paste;
    if (mainIndex >= 0) shortcuts[mainIndex] = entry;
    else shortcuts.unshift(entry);
    state.config.shortcuts = shortcuts.filter((item) => !(item.paste && item.key === key));
  } else {
    const main = shortcuts.find((item) => item.key && !item.paste);
    if (main && main.key === key) {
      showToast('粘贴快捷键不能与听写快捷键相同', 'error');
      return false;
    }
    const entry = {
      ...(pasteIndex >= 0 ? shortcuts[pasteIndex] : {}),
      key, type, enabled: true, suppress: true, hold_mode: true, paste: true,
    };
    if (pasteIndex >= 0) shortcuts[pasteIndex] = entry;
    else shortcuts.push(entry);
    state.config.shortcuts = shortcuts;
  }
  updateShortcutButtons();
  return true;
}

function keyName(event) {
  const key = event.key;
  if (key === 'Control') return event.location === 2 ? 'ctrl_r' : 'ctrl_l';
  if (key === 'Shift') return event.location === 2 ? 'shift_r' : 'shift_l';
  if (key === 'Alt') return event.location === 2 ? 'alt_r' : 'alt_l';
  if (key === 'Meta') return event.location === 2 ? 'win_r' : 'win_l';
  if (key === 'CapsLock') return 'caps_lock';
  if (key === ' ') return 'space';
  const map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up',
    ArrowDown: 'down', Escape: 'escape' };
  if (map[key]) return map[key];
  if (key.length === 1) return key.toLowerCase();
  return key.toLowerCase();
}

function joinChord(names) {
  const unique = new Set(names);
  const ordered = CHORD_ORDER.filter((name) => unique.has(name));
  ordered.push(...[...unique].filter((name) => !CHORD_ORDER.includes(name)).sort());
  return ordered.join('+');
}

function capturingButton() {
  if (state.capturing === 'main') return $('shortcut-main');
  if (state.capturing === 'paste') return $('shortcut-paste');
  return null;
}

function finishCapture(key, type = 'keyboard') {
  if (!state.capturing) return;
  const button = capturingButton();
  if (button) button.classList.remove('capturing');
  state.capturing = null;
  state.capturePressed.clear();
  $('capture-hint').textContent = '';
  updateShortcutButtons();
  if (key) setShortcut(state.capturingKind, key, type);
  state.capturingKind = null;
}

function beginCapture(kind) {
  if (state.capturing) finishCapture('');
  state.capturing = kind;
  state.capturingKind = kind;
  state.capturePressed.clear();
  const button = capturingButton();
  if (button) {
    button.classList.add('capturing');
    button.textContent = '请按下快捷键…（Esc 取消）';
  }
  $('capture-hint').textContent = '支持组合键与鼠标侧键；松开按键完成录制。';
}

function cancelCapture() {
  if (!state.capturing) return;
  state.capturingKind = null;
  finishCapture('');
}

function onCaptureKeyDown(event) {
  if (!state.capturing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    cancelCapture();
    return;
  }
  const name = keyName(event);
  if (!name) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) state.capturePressed.add(name);
}

function onCaptureKeyUp(event) {
  if (!state.capturing) return;
  event.preventDefault();
  event.stopPropagation();
  const name = keyName(event);
  if (!state.capturePressed.has(name)) return;
  const chord = joinChord(state.capturePressed);
  state.capturePressed.delete(name);
  const kind = state.capturingKind;
  const ok = setShortcut(kind, chord, 'keyboard');
  if (ok) {
    state.capturing = null;
    state.capturingKind = null;
    const button = capturingButtonFor(kind);
    if (button) button.classList.remove('capturing');
    $('capture-hint').textContent = '';
    updateShortcutButtons();
  } else {
    state.capturePressed.clear();
  }
}

function capturingButtonFor(kind) {
  return kind === 'main' ? $('shortcut-main') : kind === 'paste' ? $('shortcut-paste') : null;
}

function onCaptureMouseDown(event) {
  if (!state.capturing || event.button === 0) return;
  const names = { 1: 'middle', 3: 'x1', 4: 'x2' };
  const name = names[event.button];
  if (!name) return;
  event.preventDefault();
  event.stopPropagation();
  const kind = state.capturingKind;
  const ok = setShortcut(kind, name, 'mouse');
  if (ok) {
    state.capturing = null;
    state.capturingKind = null;
    state.capturePressed.clear();
    const button = capturingButtonFor(kind);
    if (button) button.classList.remove('capturing');
    $('capture-hint').textContent = '';
    updateShortcutButtons();
  }
}

function renderModelStatus(status) {
  state.modelStatus = status;
  $('model-status').textContent = status.status;
  $('model-advice').textContent = status.advice || '';
  $('missing-box').hidden = !(status.missing && status.missing.length);
  $('missing-list').textContent = (status.missing || []).join('\n');
  $('download-model').textContent =
    status.missing && status.missing.length ? '下载模型' : '校验／修复模型';
  $('download-model').disabled =
    $('model-type').value === 'openai_api' || Boolean(state.activeTask);
}

function renderRuntimeStatus(status) {
  state.runtimeStatus = status;
  const element = $('runtime-status');
  element.textContent = status.summary;
  element.className = `value-text ${
    status.level === 'danger' ? 'danger' : status.level === 'success' ? 'success' : ''}`;
  $('repair-runtime').disabled = Boolean(state.activeTask)
    || !['qwen_asr', 'fun_asr_nano'].includes($('model-type').value);
}

async function refreshModel(serialize = false) {
  const serial = ++modelRefreshSerial;
  try {
    const result = await window.sai.call('refresh_model', {
      model_type: $('model-type').value,
      qwen_quantization: $('qwen-quantization').value,
    });
    if (serial !== modelRefreshSerial && serialize) return;
    if (serial !== modelRefreshSerial) return;
    renderModelStatus(result.model_status);
    renderRuntimeStatus(result.runtime_status);
  } catch (error) {
    if (serial === modelRefreshSerial) showToast(`模型状态刷新失败：${cleanError(error)}`, 'error');
  }
}

function scheduleModelRefresh() {
  clearTimeout(modelRefreshTimer);
  modelRefreshTimer = setTimeout(() => { refreshModel(); }, 180);
}

function updateProgress(event) {
  const box = $('progress-box');
  const bar = $('task-progress');
  box.hidden = false;
  $('progress-label').textContent = event.label || '正在处理…';
  if (event.total > 0) {
    const percent = Math.max(0, Math.min(100, Math.round(event.done / event.total * 100)));
    bar.value = percent;
    $('progress-numbers').textContent = `${formatBytes(event.done)} / ${formatBytes(event.total)}`;
  } else {
    bar.removeAttribute('value');
    $('progress-numbers').textContent = event.done ? formatBytes(event.done) : '';
  }
}

function formatBytes(value) {
  value = Number(value) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

async function handleTaskEvent(event) {
  if (event.event === 'task_progress') {
    state.activeTask = event.task;
    if (event.task === 'update') {
      updateTaskProgress(event);
    } else {
      updateProgress(event);
      $('cancel-download').disabled = false;
      $('download-model').disabled = true;
    }
    publishLocalControls();
  } else if (event.event === 'task_done') {
    state.activeTask = null;
    if (event.task === 'update') {
      await handleUpdateTaskDone(event);
    } else {
      $('progress-box').hidden = true;
      $('cancel-download').disabled = true;
      showToast(event.message || '任务完成', 'success', 5000);
      await refreshModel();
    }
    publishLocalControls();
  } else if (event.event === 'task_error') {
    state.activeTask = null;
    if (event.task === 'update') {
      $('update-progress-box').hidden = true;
      $('update-cancel').disabled = true;
      $('update-download').disabled = false;
      $('update-status').textContent = `下载失败：${event.message}`;
      await showError('更新下载失败', event.message);
    } else {
      $('progress-box').hidden = true;
      $('cancel-download').disabled = true;
      await showError(
        event.task === 'model' ? '模型下载失败' : '运行库修复失败', event.message);
      await refreshModel();
    }
    publishLocalControls();
  } else if (event.event === 'voice_status') {
    handleVoiceStatus(event);
  } else if (event.event === 'voice_captured') {
    handleVoiceCaptured(event);
  } else if (event.event === 'voice_recording') {
    state.voice.recording = Boolean(event.active);
  } else if (event.event === 'voice_test_result') {
    handleVoiceTestResult(event);
  } else if (event.event === 'update_check_result') {
    if (event.found) {
      state.updateInfo = event;
      $('update-badge').hidden = false;
      showToast(`发现新版本 v${event.version}，点击左上角 new 查看`, '', 5000);
    }
  } else if (event.event === 'update_check_error') {
    // 自动检查失败时静默，不打扰正在操作界面的用户。
  }
}

function publishLocalControls() {
  $('download-model').disabled = Boolean(state.activeTask) ||
    $('model-type').value === 'openai_api';
  $('cancel-download').disabled = !['model', 'runtime'].includes(state.activeTask);
  $('repair-runtime').disabled = Boolean(state.activeTask)
    || !['qwen_asr', 'fun_asr_nano'].includes($('model-type').value);
  $('start-button').disabled = Boolean(state.activeTask) || state.backend.starting;
  $('stop-button').disabled = !state.backend.running && !state.backend.starting;
  if (state.activeTask !== 'update') {
    $('update-download').disabled = $('update-download').textContent.includes('安装')
      && !state.updateInfo?.can_install;
  }
}

function applyBackendState(snapshot) {
  if (!snapshot) return;
  state.backend = snapshot;
  if (!snapshot.running && !snapshot.starting && state.voice.mode) {
    void stopVoiceCapture(true);
  }
  const text = snapshot.status || '未启动';
  $('status-text').textContent = text;
  const dot = $('status-dot');
  if (text.includes('失败') || text.includes('错误')) dot.dataset.tone = 'danger';
  else if (snapshot.running) dot.dataset.tone = 'running';
  else if (snapshot.starting || snapshot.activeTask || text.includes('正在') ||
    text.includes('端口')) dot.dataset.tone = 'warning';
  else dot.dataset.tone = '';
  $('start-button').textContent = snapshot.running ? '保存并重启' : '保存并启动';
  $('start-button').disabled = snapshot.starting || Boolean(snapshot.activeTask);
  $('stop-button').disabled = !snapshot.running && !snapshot.starting;
  if (snapshot.activeTask) state.activeTask = snapshot.activeTask;
  publishLocalControls();
}

async function saveConfig({ quiet = false } = {}) {
  const config = collectConfig();
  const saved = await window.sai.saveConfig(config);
  state.config = saved;
  syncFormFromConfig();
  if (!quiet) showToast('设置已保存', 'success');
  refreshModel();
  return saved;
}

async function handleSave() {
  try {
    await saveConfig();
  } catch (error) {
    await showError('保存失败', cleanError(error));
  }
}

async function handleStart() {
  let saved;
  try {
    saved = await saveConfig({ quiet: true });
  } catch (error) {
    await showError('无法保存设置', cleanError(error));
    return;
  }
  if (saved.model_type === 'openai_api') {
    const answer = await modalChoice({
      title: '启用远程语音识别',
      body: '录音和上下文提示将发送至配置的 API 服务，可能产生费用。\n是否继续？',
      buttons: [{ label: '继续', value: 'yes', primary: true },
        { label: '取消', value: 'no' }],
    });
    if (answer !== 'yes') return;
  }
  const result = await window.sai.startBackend();
  if (!result || !result.ok) {
    const details = result?.detail || result?.message || '无法启动';
    if (result?.kind === 'runtime') {
      const answer = await modalChoice({
        title: result.message || '推理运行库异常',
        body: `${details}\n\n是否现在下载修复运行库？`,
        buttons: [{ label: '修复运行库', value: 'repair', primary: true },
          { label: '取消', value: 'no' }],
      });
      if (answer === 'repair') startRuntimeRepair(false);
    } else {
      await showError(result?.message || '无法启动', details);
    }
    return;
  }
  showToast('正在启动识别服务…');
}

function handleStartupError(payload) {
  const details = payload?.details || payload?.message || '未知错误';
  showError('组件运行失败', details);
}

async function handleStop() {
  try {
    const snapshot = await window.sai.stopBackend();
    applyBackendState(snapshot);
    showToast('已停止识别服务');
  } catch (error) {
    await showError('停止失败', error);
  }
}

async function startModelDownload() {
  if (state.activeTask) return;
  if (state.backend.running || state.backend.starting) {
    await showError('请先停止识别', '停止语音识别后再下载或校验模型。');
    return;
  }
  const modelType = $('model-type').value;
  if (modelType === 'openai_api') {
    showToast('当前是 API 模式，无需下载本地模型');
    return;
  }
  const info = state.bootstrap.model_choices.find((item) => item.key === modelType);
  const missing = state.modelStatus?.missing || [];
  const answer = await modalChoice({
    title: missing.length ? '下载模型' : '校验／修复模型',
    body: `${info?.label || modelType}\n\n将下载并校验模型到：\n${state.bootstrap.paths.models}\n\n` +
      (missing.length ? `当前缺少 ${missing.length} 个文件。` : '已存在的文件会先校验再跳过。') +
      '\n\n下载过程可取消，已完成的文件会保留。',
    buttons: [{ label: missing.length ? '开始下载' : '开始校验', value: 'yes', primary: true },
      { label: '取消', value: 'no' }],
  });
  if (answer !== 'yes') return;
  try {
    await window.sai.call('download_model', {
      model_type: modelType,
      qwen_quantization: $('qwen-quantization').value,
    });
    state.activeTask = 'model';
    $('download-model').disabled = true;
    $('cancel-download').disabled = false;
    updateProgress({ label: '正在准备下载…', done: 0, total: 0 });
  } catch (error) {
    await showError('无法开始下载', error);
  }
}

function startRuntimeRepair(confirm = true) {
  void (async () => {
    if (state.activeTask) return;
    if (state.backend.running || state.backend.starting) {
      await showError('请先停止识别', '停止语音识别后再修复运行库。');
      return;
    }
    if (confirm) {
      const answer = await modalChoice({
        title: '修复推理运行库',
        body: '将从 GitHub 下载 llama.cpp 运行库并校验。\n修复期间请不要启动或退出 SAI。是否继续？',
        buttons: [{ label: '开始修复', value: 'yes', primary: true },
          { label: '取消', value: 'no' }],
      });
      if (answer !== 'yes') return;
    }
    try {
      await window.sai.call('repair_runtime');
      state.activeTask = 'runtime';
      $('repair-runtime').disabled = true;
      $('cancel-download').disabled = false;
      updateProgress({ label: '正在准备运行库下载…', done: 0, total: 0 });
    } catch (error) {
      await showError('无法修复运行库', error);
    }
  })();
}

async function handleTestApi() {
  if (state.backend.running || state.backend.starting) {
    await showError('请先停止识别', '停止语音识别后再测试连接。');
    return;
  }
  const button = $('test-api');
  button.disabled = true;
  const result = $('api-test-result');
  result.className = 'hint warning';
  result.textContent = '正在连接并发送 1 秒测试音频…';
  try {
    const data = await window.sai.call('test_api', {
      payload: {
        asr_api_base_url: $('api-base-url').value.trim(),
        asr_api_model: $('api-model').value.trim(),
        asr_api_key: $('api-key').value,
        asr_api_timeout: Number($('api-timeout').value) || 60,
        asr_api_allow_http: $('api-allow-http').checked,
      },
    });
    result.className = 'hint success';
    result.textContent = data.message;
  } catch (error) {
    result.className = 'hint error';
    result.textContent = cleanError(error);
  } finally {
    button.disabled = false;
  }
}

async function detectHardware() {
  const button = $('detect-hardware');
  button.disabled = true;
  $('apply-hardware').disabled = true;
  $('hardware-hint').textContent = '';
  $('hardware-text').textContent = '正在检测 CPU、内存和显卡…';
  try {
    const result = await window.sai.call('detect_hardware');
    state.hardware = result;
    $('hardware-text').textContent = result.text;
    $('apply-hardware').disabled = !result.recommendation?.settings;
  } catch (error) {
    $('hardware-text').textContent = `设备检测失败：${cleanError(error)}\n可以继续手动选择模型。`;
  } finally {
    button.disabled = false;
  }
}

async function applyHardware() {
  if (!state.hardware?.recommendation) return;
  if (state.backend.running || state.backend.starting) {
    await showError('暂时无法应用', '请先停止识别服务。');
    return;
  }
  if (state.activeTask) {
    await showError('暂时无法应用', '请先等待模型下载或运行库修复结束。');
    return;
  }
  const recommendation = state.hardware.recommendation;
  const answer = await modalChoice({
    title: '应用硬件建议',
    body: `${recommendation.reason}\n\n将更改模型、量化和 GPU 设置；麦克风、API 密钥和热词保持不变。\n尚不会保存或启动，是否应用？`,
    buttons: [{ label: '应用', value: 'yes', primary: true },
      { label: '取消', value: 'no' }],
  });
  if (answer !== 'yes') return;
  const settings = recommendation.settings || {};
  if ('model_type' in settings) setSelectValue($('model-type'), settings.model_type);
  if ('qwen_quantization' in settings) setSelectValue($('qwen-quantization'), settings.qwen_quantization);
  if ('onnx_provider' in settings) setSelectValue($('onnx-provider'), settings.onnx_provider);
  if ('llm_use_gpu' in settings) $('llm-use-gpu').checked = Boolean(settings.llm_use_gpu);
  showToast('建议已填入识别设置；确认模型文件就绪后保存并启动', '', 5000);
  await refreshModel();
}

async function loadHotwords(force = false) {
  if (state.hot.loaded && !force &&
      (await hasHotwordChanges())) return;
  const result = await window.sai.call('hotword_read');
  state.hot.files = result.files;
  state.hot.originals = { ...result.files };
  $('hot-text').value = result.files['hot.txt'] || '';
  $('rule-text').value = result.files['hot-rule.txt'] || '';
  state.hot.loaded = true;
  setHotwordStatus('');
  await refreshRuleRows();
}

async function hasHotwordChanges() {
  return $('hot-text').value !== (state.hot.originals['hot.txt'] || '') ||
    $('rule-text').value !== (state.hot.originals['hot-rule.txt'] || '');
}

function setHotwordStatus(text, tone = '') {
  const node = $('hotword-status');
  node.textContent = text;
  node.className = `hint ${tone}`;
}

async function refreshRuleRows() {
  try {
    state.hot.ruleRows = await window.sai.call(
      'hotword_rule_rows', { content: $('rule-text').value });
    state.hot.ruleSelected = null;
    renderRuleTable();
  } catch (error) {
    setHotwordStatus(`解析替换规则失败：${cleanError(error)}`, 'error');
  }
}

function updateRuleControls() {
  const selected = state.hot.ruleSelected;
  $('rule-change').disabled = selected === null;
  $('rule-delete').disabled = selected === null;
  $('rule-selection').textContent = selected === null
    ? '' : `已选中第 ${selected + 1} 行（行号按文本文件计）`;
}

function renderRuleTable() {
  const body = $('rule-table-body');
  body.innerHTML = '';
  for (const row of state.hot.ruleRows) {
    const tr = document.createElement('tr');
    tr.dataset.index = String(row.index);
    if (state.hot.ruleSelected === row.index) tr.className = 'selected';
    const source = document.createElement('td');
    source.textContent = row.source;
    const target = document.createElement('td');
    target.textContent = row.target;
    tr.append(source, target);
    tr.addEventListener('click', () => {
      state.hot.ruleSelected = row.index;
      $('rule-source').value = row.source;
      $('rule-target').value = row.target;
      renderRuleTable();
      updateRuleControls();
    });
    body.appendChild(tr);
  }
  $('rule-table-empty').hidden = state.hot.ruleRows.length > 0;
  updateRuleControls();
}

async function mutateRule(action) {
  const title = action === 'add' ? '无法添加' : action === 'change' ? '无法修改' : '无法删除';
  if (action === 'delete') {
    const answer = await modalChoice({
      title: '删除替换',
      body: '删除选中的替换条目？',
      buttons: [{ label: '删除', value: 'yes', danger: true },
        { label: '取消', value: 'no', primary: true }],
    });
    if (answer !== 'yes') return;
  }
  try {
    const result = await window.sai.call('hotword_rule_mutate', {
      content: $('rule-text').value,
      action,
      index: action === 'add' ? null : state.hot.ruleSelected,
      source: $('rule-source').value,
      target: $('rule-target').value,
    });
    $('rule-text').value = result.content;
    state.hot.ruleRows = result.rows;
    state.hot.ruleSelected = null;
    $('rule-source').value = '';
    $('rule-target').value = '';
    renderRuleTable();
    setHotwordStatus('有未保存的修改', 'warning');
  } catch (error) {
    await showError(title, error);
  }
}

function showHotTab(name) {
  state.hotTab = name;
  document.querySelectorAll('.tab').forEach(
    (tab) => tab.classList.toggle('active', tab.dataset.hotTab === name));
  document.querySelectorAll('.hot-panel').forEach(
    (panel) => { panel.hidden = panel.dataset.hotPanel !== name; });
  $('hotword-buttons').hidden = name === 'voice';
  if (name === 'simple') void refreshRuleRows();
  if (name === 'voice') void loadVoicePhrases();
}

async function loadVoicePhrases() {
  const list = $('voice-list');
  list.textContent = '正在读取语音短语…';
  try {
    const result = await window.sai.call('voice_phrase_list');
    if (!result.ok) {
      list.textContent = `读取语音短语失败：${result.message}`;
      return;
    }
    state.voice.items = result.items;
    if (!result.items.some((item) => item.id === state.voice.selectedId)) {
      state.voice.selectedId = null;
    }
    renderVoiceList();
    if (result.merged) showToast(`已合并 ${result.merged} 个重复词条`, '', 4000);
    void loadVoiceDeviceInfo();
  } catch (error) {
    list.textContent = `读取语音短语失败：${cleanError(error)}`;
  }
  updateVoiceControls();
}

function renderVoiceList() {
  const list = $('voice-list');
  list.innerHTML = '';
  $('voice-count').textContent = `${state.voice.items.length} / 50 条`;
  if (!state.voice.items.length) {
    const empty = document.createElement('div');
    empty.className = 'voice-empty';
    empty.textContent = '还没有语音短语样本。';
    list.appendChild(empty);
    return;
  }
  for (const item of state.voice.items) {
    const row = document.createElement('div');
    row.className = `voice-item ${state.voice.selectedId === item.id ? 'selected' : ''}`;
    row.tabIndex = 0;
    const info = document.createElement('div');
    const text = document.createElement('div');
    text.textContent = item.text;
    const small = document.createElement('small');
    small.textContent = `${item.samples} / 3 份样本 · ${Number(item.duration || 0).toFixed(1)}s`
      + ` · ${item.created_at || ''}`;
    info.append(text, small);
    row.append(info);
    const select = () => {
      state.voice.selectedId = item.id;
      $('voice-text').value = item.text;
      renderVoiceList();
      updateVoiceControls();
    };
    row.addEventListener('click', select);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        select();
      }
    });
    list.appendChild(row);
  }
}

function selectedVoiceItem() {
  return state.voice.items.find((item) => item.id === state.voice.selectedId) || null;
}

function updateVoiceControls() {
  $('voice-record').textContent = state.voice.mode === 'panel' ? '取消录制' : '开始录制';
  $('voice-test').textContent = state.voice.mode === 'test' ? '取消测试' : '语音测试';
  const hasSelection = Boolean(selectedVoiceItem());
  $('voice-play').disabled = !hasSelection;
  $('voice-delete').disabled = !hasSelection;
  $('voice-pending-play').disabled = !state.voice.pending;
  $('voice-pending-save').disabled = !state.voice.pending;
  $('voice-pending-discard').disabled = !state.voice.pending;
}

async function loadVoiceDeviceInfo() {
  try {
    const result = await window.sai.call('voice_device_info');
    $('voice-device-text').textContent = result.text || '';
    state.voice.deviceLoaded = true;
  } catch (error) {
    $('voice-device-text').textContent = `当前麦克风：读取失败（${cleanError(error)}）`;
  }
}

function handleVoiceStatus(event) {
  const target = event.mode === 'test' || state.voice.mode === 'test'
    ? $('voice-test-status') : $('voice-capture-status');
  target.textContent = event.text || '';
}

function handleVoiceCaptured(event) {
  state.voice.pending = true;
  state.voice.pendingInfo = event;
  const warning = event.low_volume ? '，音量偏低，建议靠近麦克风或用耳机麦克风' : '';
  $('voice-capture-status').textContent =
    `已录制 ${Number(event.duration).toFixed(1)} 秒（音量 ${Number(event.peak).toFixed(2)}${warning}），填写文字后保存`;
  updateVoiceControls();
}

function handleVoiceTestResult(event) {
  $('voice-test-status').textContent = event.message || '';
  if (event.matched && event.text) {
    $('hotword-sample').value = event.text;
    void runHotwordPreview();
  } else {
    $('hotword-result').value = '未命中语音短语';
  }
}

async function startVoiceCapture(mode) {
  if (!state.backend.running) {
    await showError('识别未启动',
      state.backend.starting
        ? '识别模型正在载入，载入完成后按住录音键即可录制。'
        : '请先在主界面点击「保存并启动」；模型就绪后再开始录制语音短语。');
    return;
  }
  try {
    const result = await window.sai.call('voice_capture_start', { mode });
    if (!result.ok) {
      await showError('无法开始录音', result.message || '录音设备不可用');
      return;
    }
    state.voice.mode = mode;
    updateVoiceControls();
  } catch (error) {
    await showError('无法开始录音', error);
  }
}

async function stopVoiceCapture(silent = false) {
  const previous = state.voice.mode;
  if (!previous) return;
  try {
    await window.sai.call('voice_capture_stop');
  } catch (error) {
    if (!silent) await showError('无法停止录音', error);
  }
  state.voice.mode = null;
  state.voice.recording = false;
  updateVoiceControls();
  if (!silent) {
    if (previous === 'test') $('voice-test-status').textContent = '';
    else $('voice-capture-status').textContent = '点「开始录制」后，录音键用于录制语音短语。';
  }
}

async function toggleVoiceRecord() {
  if (state.voice.mode === 'panel') await stopVoiceCapture();
  else await startVoiceCapture('panel');
}

async function toggleVoiceTest() {
  if (state.voice.mode === 'test') {
    await stopVoiceCapture();
    return;
  }
  if (!state.voice.items.length) {
    await showError('还没有语音短语', '请先在「语音短语」页录制短语，再回来测试。');
    return;
  }
  await startVoiceCapture('test');
}

function clearVoiceSelection() {
  if (state.voice.selectedId !== null) {
    state.voice.selectedId = null;
    renderVoiceList();
    updateVoiceControls();
  }
}

async function playVoicePending() {
  try {
    await window.sai.call('voice_pending_play');
  } catch (error) {
    await showError('无法播放', error);
  }
}

async function saveVoicePending() {
  try {
    const result = await window.sai.call(
      'voice_pending_save', { text: $('voice-text').value });
    state.voice.pending = false;
    state.voice.pendingInfo = null;
    $('voice-text').value = '';
    if (result.count > 1) $('voice-capture-status').textContent =
      `已保存「${result.text}」（第 ${result.count} 份样本，最多 3 份）`;
    else $('voice-capture-status').textContent = `已保存「${result.text}」`;
    updateVoiceControls();
    await loadVoicePhrases();
  } catch (error) {
    await showError('保存失败', error);
  }
}

async function discardVoicePending() {
  try {
    await window.sai.call('voice_pending_discard');
  } catch (error) {
    await showError('无法放弃录音', error);
  }
  state.voice.pending = false;
  state.voice.pendingInfo = null;
  $('voice-text').value = '';
  $('voice-capture-status').textContent = '点「开始录制」后，录音键用于录制语音短语。';
  updateVoiceControls();
}

async function playSelectedVoice() {
  const item = selectedVoiceItem();
  if (!item) return;
  try {
    await window.sai.call('voice_phrase_play', { phrase_id: item.id });
  } catch (error) {
    await showError('无法播放', error);
  }
}

async function deleteSelectedVoice() {
  const item = selectedVoiceItem();
  if (!item) return;
  const answer = await modalChoice({
    title: '删除短语',
    body: '删除选中的语音短语及其录音？',
    buttons: [{ label: '删除', value: 'yes', danger: true },
      { label: '取消', value: 'no', primary: true }],
  });
  if (answer !== 'yes') return;
  try {
    await window.sai.call('voice_phrase_delete', { phrase_id: item.id });
    state.voice.selectedId = null;
    await loadVoicePhrases();
  } catch (error) {
    await showError('删除失败', error);
  }
}

async function runHotwordPreview() {
  try {
    const result = await window.sai.call('hotword_preview', {
      text: $('hotword-sample').value,
      hot: $('hot-text').value,
      rule: $('rule-text').value,
    });
    $('hotword-result').value = result.text;
  } catch (error) {
    $('hotword-result').value = '';
    await showError('替换测试失败', error);
  }
}

async function saveHotword() {
  if (state.hotTab === 'voice') return;
  const name = state.hotTab === 'hot' ? 'hot.txt' : 'hot-rule.txt';
  const textarea = state.hotTab === 'hot' ? $('hot-text') : $('rule-text');
  if (textarea.value === (state.hot.originals[name] || '')) {
    showToast('当前页没有修改');
    return;
  }
  try {
    const result = await window.sai.call('hotword_write', {
      name, content: textarea.value, expected: state.hot.originals[name] || '',
    });
    if (!result.ok) {
      setHotwordStatus(result.message || '保存失败', 'error');
      return;
    }
    state.hot.originals[name] = textarea.value;
    setHotwordStatus(`已保存 ${name}，客户端会自动热加载。`, 'success');
    showToast('热词文件已保存', 'success');
    if (name === 'hot-rule.txt') await refreshRuleRows();
  } catch (error) {
    setHotwordStatus(`保存失败：${cleanError(error)}`, 'error');
  }
}

async function reloadHotwords() {
  if (await hasHotwordChanges()) {
    const answer = await modalChoice({
      title: '重新加载热词文件',
      body: '当前有尚未保存的修改。重新加载会丢弃这些修改，是否继续？',
      buttons: [{ label: '重新加载', value: 'yes', danger: true },
        { label: '取消', value: 'no', primary: true }],
    });
    if (answer !== 'yes') return;
  }
  try {
    await loadHotwords(true);
  } catch (error) {
    setHotwordStatus(`读取失败：${cleanError(error)}`, 'error');
  }
}

async function handleCheckUpdate() {
  const button = $('check-update');
  button.disabled = true;
  shareText('正在检查更新…');
  try {
    const info = await window.sai.call('check_update', { manual: true });
    if (!info.found) {
      const body = info.skipped
        ? `v${info.version} 已在你选择“跳过此版本”的范围里。`
        : `当前已是最新版本 v${state.bootstrap.version}。`;
      await modalChoice({ title: '检查更新', body });
      return;
    }
    openUpdateDialog(info);
  } catch (error) {
    await showError('检查更新失败', error);
  } finally {
    button.disabled = false;
  }
}

function shareText(text) {
  showToast(text, '', 2000);
}

function openUpdateDialog(info) {
  state.updateInfo = info;
  $('update-badge').hidden = false;
  $('update-title').textContent =
    `发现新版本 v${info.version}（当前 v${info.current_version || state.bootstrap.version}）`;
  const published = String(info.published_at || '').slice(0, 10);
  $('update-meta').textContent = published
    ? `发布日期：${published}` : 'GitHub 发布页有新版本';
  $('update-notes').textContent = info.notes || '（该版本没有填写更新说明）';
  $('update-status').textContent = '';
  $('update-progress-box').hidden = true;
  $('update-progress').value = 0;
  $('update-download').textContent = info.installable ? '下载并安装' : '下载安装包';
  $('update-download').disabled = Boolean(state.activeTask) || !info.can_install;
  if (!info.can_install) $('update-status').textContent = '该版本没有提供安装包，可打开发布页查看。';
  $('update-cancel').disabled = state.activeTask !== 'update';
  const dialog = $('update-modal');
  if (!dialog.open) dialog.showModal();
}

function closeUpdateDialog(cancel = true) {
  if (cancel && state.activeTask === 'update') {
    void window.sai.call('cancel_task', { task: 'update' });
  }
  const dialog = $('update-modal');
  if (dialog.open) dialog.close();
}

function updateTaskProgress(event) {
  $('update-progress-box').hidden = false;
  $('update-progress-label').textContent = event.label || '正在下载…';
  const bar = $('update-progress');
  if (event.total > 0) {
    bar.value = Math.max(0, Math.min(100, Math.round(event.done / event.total * 100)));
    $('update-progress-numbers').textContent =
      `${formatBytes(event.done)} / ${formatBytes(event.total)}`;
  } else {
    bar.removeAttribute('value');
    $('update-progress-numbers').textContent = event.done ? formatBytes(event.done) : '';
  }
  $('update-status').textContent = event.label || '';
}

async function startUpdateDownload() {
  const info = state.updateInfo;
  if (!info) return;
  if (state.activeTask) {
    showToast('请等待当前下载或修复任务结束。');
    return;
  }
  try {
    await window.sai.call('update_download');
    state.activeTask = 'update';
    $('update-progress-box').hidden = false;
    $('update-progress').value = 0;
    $('update-status').textContent = `准备下载 ${info.installer_name || '安装包'}…`;
    $('update-download').disabled = true;
    $('update-cancel').disabled = false;
    publishLocalControls();
  } catch (error) {
    await showError('无法开始下载更新', error);
  }
}

async function handleUpdateTaskDone(event) {
  $('update-progress-box').hidden = true;
  $('update-cancel').disabled = true;
  $('update-download').disabled = false;
  $('update-status').textContent = event.message || '';
  if (!event.installer) return;
  const info = state.updateInfo;
  if (info?.installable) {
    const answer = await modalChoice({
      title: '安装更新',
      body: `将关闭 SAI 并静默安装 v${info.version}，安装完成后自动重新启动。\n\n是否继续？`,
      buttons: [{ label: '安装并重启', value: 'yes', primary: true },
        { label: '取消', value: 'no' }],
    });
    if (answer === 'yes') {
      const result = await window.sai.installUpdate(event.installer);
      if (result && !result.ok) await showError('无法安装更新', result.message || '未知错误');
    }
    return;
  }
  const answer = await modalChoice({
    title: '安装包已下载',
    body: `安装包已保存到：\n${event.installer}\n\n当前是便携版或源码运行，不会自动安装；可手动运行安装包完成升级。`,
    buttons: [{ label: '打开所在文件夹', value: 'open', primary: true },
      { label: '关闭', value: 'close' }],
  });
  if (answer === 'open') await window.sai.showItemInFolder(event.installer);
}

async function skipUpdate() {
  const info = state.updateInfo;
  if (!info) return;
  try {
    await window.sai.call('update_skip', { version: info.version });
    state.updateInfo = null;
    $('update-badge').hidden = true;
    closeUpdateDialog(false);
    showToast(`已跳过 v${info.version}`, '', 4000);
  } catch (error) {
    await showError('跳过版本失败', error);
  }
}

async function openFolder(kind) {
  try {
    const result = await window.sai.openFolder(kind);
    if (result) showToast(`无法打开目录：${result}`, 'error');
  } catch (error) {
    await showError('无法打开目录', error);
  }
}

async function changeDataDir() {
  if (state.backend.running || state.backend.starting) {
    await showError('暂时无法更改', '请先停止识别服务。');
    return;
  }
  const target = await window.sai.chooseDirectory(state.bootstrap.paths.data_dir);
  if (!target || target === state.bootstrap.paths.data_dir) return;
  const answer = await modalChoice({
    title: '更改数据目录',
    body: `新数据目录：\n${target}\n\n可以把现有配置、热词、录音和模型移动到新目录，也可以只切换位置。\n切换后 SAI 会自动重启。`,
    buttons: [
      { label: '移动数据并重启', value: 'move', primary: true },
      { label: '仅切换位置并重启', value: 'switch' },
      { label: '取消', value: 'cancel' },
    ],
    cancelValue: 'cancel',
  });
  if (answer === 'cancel') return;
  const result = await window.sai.changeDataDir(target, answer === 'move');
  if (!result.ok) {
    await showError('更改数据目录失败', result.message || '未知错误');
    return;
  }
  if (result.failed && result.failed.length) {
    await showError('部分文件未能移动', result.failed.join('\n'));
  }
  await modalChoice({ title: '数据目录已切换', body: 'SAI 即将重新启动。' });
  await window.sai.relaunch();
}

function showPage(name) {
  if (state.page === 'hotwords' && name !== 'hotwords' && state.voice.mode) {
    void stopVoiceCapture(true);
  }
  state.page = name;
  document.querySelectorAll('.page').forEach(
    (page) => { page.hidden = page.dataset.page !== name; });
  document.querySelectorAll('.nav-item').forEach(
    (item) => item.classList.toggle('active', item.dataset.page === name));
  $('page-title').textContent = PAGE_META[name][0];
  $('page-subtitle').textContent = PAGE_META[name][1];
  $('page-scroll').scrollTop = 0;
  if (name === 'hardware' && !state.hardware) void detectHardware();
  if (name === 'hotwords') void ensureHotwords();
}

async function ensureHotwords() {
  try {
    if (!state.hot.loaded) await loadHotwords();
    if (state.hotTab === 'voice') await loadVoicePhrases();
  } catch (error) {
    setHotwordStatus(`读取热词失败：${cleanError(error)}`, 'error');
  }
}

function bindEvents() {
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.addEventListener('click', () => showPage(item.dataset.page));
  });
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => showHotTab(tab.dataset.hotTab));
  });
  $('model-type').addEventListener('change', () => {
    $('qwen-quantization').disabled = $('model-type').value !== 'qwen_asr';
    $('download-model').disabled = $('model-type').value === 'openai_api';
    scheduleModelRefresh();
  });
  $('qwen-quantization').addEventListener('change', scheduleModelRefresh);
  $('refresh-model').addEventListener('click', () => void refreshModel());
  $('download-model').addEventListener('click', () => void startModelDownload());
  $('cancel-download').addEventListener('click', () => {
    if (!state.activeTask) return;
    void window.sai.call('cancel_task', { task: state.activeTask });
    showToast('正在取消…');
  });
  $('repair-runtime').addEventListener('click', () => startRuntimeRepair(true));
  $('refresh-audio').addEventListener('click', async () => {
    try {
      state.devices = await window.sai.call('get_audio_devices', { refresh: true });
      populateAudioDevices(state.config.audio_device);
      showToast('录音设备已刷新');
    } catch (error) {
      await showError('刷新设备失败', error);
    }
  });
  $('open-audio').addEventListener('click', () => void openFolder('audio'));
  $('open-data').addEventListener('click', () => void openFolder('data'));
  $('change-data').addEventListener('click', () => void changeDataDir());
  $('shortcut-main').addEventListener('click', () => beginCapture('main'));
  $('shortcut-paste').addEventListener('click', () => beginCapture('paste'));
  $('clear-paste-shortcut').addEventListener('click', () => {
    state.config.shortcuts = (state.config.shortcuts || []).filter((item) => !item.paste);
    updateShortcutButtons();
  });
  window.addEventListener('keydown', onCaptureKeyDown, true);
  window.addEventListener('keyup', onCaptureKeyUp, true);
  window.addEventListener('mousedown', onCaptureMouseDown, true);
  window.addEventListener('blur', cancelCapture);
  $('save-button').addEventListener('click', () => void handleSave());
  $('start-button').addEventListener('click', () => void handleStart());
  $('stop-button').addEventListener('click', () => void handleStop());
  $('test-api').addEventListener('click', () => void handleTestApi());
  $('detect-hardware').addEventListener('click', () => void detectHardware());
  $('apply-hardware').addEventListener('click', () => void applyHardware());
  $('save-hotword').addEventListener('click', () => void saveHotword());
  $('reload-hotword').addEventListener('click', () => void reloadHotwords());
  $('reload-voice').addEventListener('click', () => void loadVoicePhrases());
  $('rule-add').addEventListener('click', () => void mutateRule('add'));
  $('rule-change').addEventListener('click', () => void mutateRule('change'));
  $('rule-delete').addEventListener('click', () => void mutateRule('delete'));
  $('voice-record').addEventListener('click', () => void toggleVoiceRecord());
  $('voice-play').addEventListener('click', () => void playSelectedVoice());
  $('voice-delete').addEventListener('click', () => void deleteSelectedVoice());
  $('voice-pending-play').addEventListener('click', () => void playVoicePending());
  $('voice-pending-save').addEventListener('click', () => void saveVoicePending());
  $('voice-pending-discard').addEventListener('click', () => void discardVoicePending());
  $('voice-test').addEventListener('click', () => void toggleVoiceTest());
  $('test-hotword').addEventListener('click', () => {
    if (state.voice.mode === 'test') void stopVoiceCapture(true);
    void runHotwordPreview();
  });
  $('update-download').addEventListener('click', () => void startUpdateDownload());
  $('update-cancel').addEventListener('click', () => {
    if (state.activeTask === 'update') {
      void window.sai.call('cancel_task', { task: 'update' });
    }
  });
  $('update-later').addEventListener('click', () => closeUpdateDialog(true));
  $('update-skip').addEventListener('click', () => void skipUpdate());
  $('update-page').addEventListener('click', () => {
    if (state.updateInfo?.page_url) void window.sai.openExternal(state.updateInfo.page_url);
  });
  $('update-modal').addEventListener('cancel', (event) => {
    event.preventDefault();
    closeUpdateDialog(true);
  });
  $('check-update').addEventListener('click', () => void handleCheckUpdate());
  $('update-badge').addEventListener('click', () => {
    if (state.updateInfo) openUpdateDialog(state.updateInfo);
  });
}

async function init() {
  bindEvents();
  try {
    state.bootstrap = await window.sai.bootstrap();
    state.config = state.bootstrap.config;
    state.modelStatus = state.bootstrap.model_status;
    state.runtimeStatus = state.bootstrap.runtime_status;
    fillStaticFields();
    renderModelStatus(state.modelStatus);
    renderRuntimeStatus(state.runtimeStatus);
    $('qwen-quantization').disabled = state.config.model_type !== 'qwen_asr';
    applyBackendState(await window.sai.backendState());
    showPage('home');
    window.sai.onBackendState(applyBackendState);
    window.sai.onTaskEvent(handleTaskEvent);
    window.sai.onStartupError(handleStartupError);
    window.sai.onConfigUpdated((config) => {
      if (!config) return;
      state.config.close_behavior = config.close_behavior;
      setSelectValue($('close-behavior'), config.close_behavior);
    });
    window.sai.onUpdateAvailable((info) => {
      if (!info?.found) return;
      state.updateInfo = info;
      $('update-badge').hidden = false;
      showToast(`发现新版本 v${info.version}，点击左上角 new 查看`, '', 5000);
    });
    window.sai.onBridgeExit((payload) => {
      void showError('Python 后端已退出', payload?.message || '后端进程意外退出');
    });
    window.addEventListener('blur', () => {
      if (state.voice.mode) void stopVoiceCapture(true);
    });
  } catch (error) {
    document.body.innerHTML =
      `<pre style="white-space:pre-wrap;padding:24px;color:#9e3232">无法加载界面：${cleanError(error)}</pre>`;
  }
}

void init();
