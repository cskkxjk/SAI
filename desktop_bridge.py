# coding: utf-8
"""JSON-lines bridge for the Electron desktop window.

Electron 主进程通过 stdin/stdout 与本进程通信；每次请求一行 JSON，响应用
``id`` 关联，下载和运行库修复等长任务会另发 ``event`` 消息。这里只复用
原有的 Python 业务代码，不再创建 Tk 窗口。
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import traceback
from pathlib import Path


def _import_runtime():
    from config_client import __version__
    from core import update_checker
    from core.audio_devices import physical_input_devices
    import gui_launcher

    return __version__, update_checker, physical_input_devices, gui_launcher


APP_VERSION, update_checker, physical_input_devices, gui_launcher = _import_runtime()
ROOT = gui_launcher.ROOT
MODEL_ROOT = gui_launcher.MODEL_ROOT
CONFIG = gui_launcher.CONFIG
DATA_DIR = Path(CONFIG).parent
APP_DIR = gui_launcher.APP_DIR
DEFAULT_MIC = gui_launcher.DEFAULT_MIC
MODEL_CHOICES = gui_launcher.MODEL_CHOICES
MODEL_INFO = gui_launcher.MODEL_INFO
GGUF_MODELS = gui_launcher.GGUF_MODELS

DEFAULT_CONFIG = {
    "model_type": "fun_asr_nano",
    "qwen_quantization": "q5_k",
    "onnx_provider": "AUTO",
    "llm_use_gpu": True,
    "language": "auto",
    "threshold": 0.3,
    "context": "",
    "audio_device": None,
    "keep_microphone_open": False,
    "save_audio": True,
    "audio_keep_days": 3,
    "auto_check_update": True,
    "voice_phrase": False,
    "close_behavior": "ask",
    "asr_api_base_url": "https://api.openai.com/v1",
    "asr_api_model": "whisper-1",
    "asr_api_key": "",
    "asr_api_timeout": 60,
    "asr_api_allow_http": False,
    "shortcuts": list(gui_launcher.DEFAULT_SHORTCUTS),
}


def _json_safe(value):
    """把 Path/tuple 等转换成能发送给 Electron 的数据。"""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return {str(key): _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [_json_safe(item) for item in value]
    return str(value)


def _model_key(value):
    if value in MODEL_CHOICES:
        return value
    for key, label in MODEL_CHOICES.items():
        if value == label:
            return key
    return value


def _read_raw_config():
    try:
        data = json.loads(Path(CONFIG).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _normalize_shortcuts(value):
    result = []
    source = value if isinstance(value, list) else DEFAULT_CONFIG["shortcuts"]
    for item in source:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip()
        kind = item.get("type") or "keyboard"
        if not key or kind not in ("keyboard", "mouse"):
            continue
        entry = {"key": key, "type": kind, "enabled": bool(item.get("enabled", True)),
                 "suppress": True, "hold_mode": True}
        if item.get("paste"):
            entry["paste"] = True
        result.append(entry)
    return result or [dict(DEFAULT_CONFIG["shortcuts"][0])]


def load_config():
    """读取 config_gui.json，补齐 Tk 版会填入的默认值与规范化字段。"""
    raw = _read_raw_config()
    data = dict(raw)
    for key, default in DEFAULT_CONFIG.items():
        if key not in data or data[key] is None:
            data[key] = default
    data["model_type"] = _model_key(data.get("model_type"))
    if data["model_type"] not in MODEL_CHOICES:
        data["model_type"] = DEFAULT_CONFIG["model_type"]
    if data.get("qwen_quantization") not in ("q5_k", "q4_k"):
        data["qwen_quantization"] = "q5_k"
    if data.get("onnx_provider") not in ("AUTO", "CPU"):
        data["onnx_provider"] = "AUTO"
    if raw.get("close_action") in ("ask", "tray", "exit"):
        data["close_behavior"] = raw["close_action"]
    elif raw.get("close_behavior") in gui_launcher.CLOSE_LABELS:
        data["close_behavior"] = gui_launcher.CLOSE_LABELS[raw["close_behavior"]]
    elif data.get("close_behavior") not in ("ask", "tray", "exit"):
        data["close_behavior"] = "ask"
    data["shortcuts"] = _normalize_shortcuts(raw.get("shortcuts", data["shortcuts"]))
    data["audio_device"] = raw.get("audio_device")
    data["threshold"] = float(data.get("threshold", 0.3))
    try:
        data["audio_keep_days"] = int(float(data.get("audio_keep_days", 3)))
    except (TypeError, ValueError):
        data["audio_keep_days"] = 3
    for key in ("llm_use_gpu", "keep_microphone_open", "save_audio",
                "auto_check_update", "voice_phrase", "asr_api_allow_http"):
        data[key] = bool(data.get(key))
    return data


def _config_payload(payload):
    """校验界面提交的配置并生成写入 config_gui.json 的内容。"""
    data = load_config()
    incoming = payload if isinstance(payload, dict) else {}
    for key in DEFAULT_CONFIG:
        if key in incoming:
            data[key] = incoming[key]
    data["model_type"] = _model_key(data.get("model_type"))
    if data["model_type"] not in MODEL_CHOICES:
        raise ValueError("未知的识别模型")
    try:
        threshold = float(data["threshold"])
        if not (threshold >= 0) or threshold == float("inf"):
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError("快捷键阈值必须是非负数。")
    try:
        keep_days = int(float(data["audio_keep_days"]))
        if keep_days < 0:
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError("录音保留天数必须是不小于 0 的整数，0 表示永久保留。")
    if data.get("onnx_provider") not in ("AUTO", "CPU"):
        data["onnx_provider"] = "AUTO"
    if data.get("qwen_quantization") not in ("q5_k", "q4_k"):
        data["qwen_quantization"] = "q5_k"
    if data.get("close_behavior") not in ("ask", "tray", "exit"):
        data["close_behavior"] = "ask"

    base_url = str(data.get("asr_api_base_url") or "").strip()
    model_name = str(data.get("asr_api_model") or "").strip()
    try:
        timeout = float(data.get("asr_api_timeout", 60))
    except (TypeError, ValueError):
        timeout = 60
    if data.get("model_type") == "openai_api":
        from core.api_transcription_config import validate_api_settings

        base_url, model_name, timeout = validate_api_settings(
            base_url, model_name, timeout, bool(data.get("asr_api_allow_http")))
    data.update(
        threshold=threshold,
        audio_keep_days=keep_days,
        asr_api_base_url=base_url,
        asr_api_model=model_name,
        asr_api_timeout=timeout,
        audio_device=data.get("audio_device") or None,
        shortcuts=_normalize_shortcuts(data.get("shortcuts")),
        child_tray=False,
        close_action=data["close_behavior"],
        close_action_remembered=data["close_behavior"] in ("tray", "exit"),
    )
    for key in ("llm_use_gpu", "keep_microphone_open", "save_audio",
                "auto_check_update", "voice_phrase", "asr_api_allow_http"):
        data[key] = bool(data.get(key))
    return data


def _write_config(data):
    path = Path(CONFIG)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(_json_safe(data), ensure_ascii=False, indent=2),
                    encoding="utf-8")
    os.replace(temp, path)


def _model_status(model_type, quantization):
    key = _model_key(model_type)
    info = MODEL_INFO.get(key)
    if not info:
        return {"missing": [], "total": 0, "status": "未知模型", "advice": "",
                "level": "danger"}
    if key == "openai_api":
        return {
            "missing": [], "total": 0,
            "status": "无需本地模型；服务可用性以实际转写结果为准",
            "advice": "建议：" + info["advice"], "level": "success",
        }
    from core.model_download import missing_files

    missing = missing_files(MODEL_ROOT, key, quantization)
    total = len(info["files"])
    advice = info["advice"]
    if key == "qwen_asr":
        advice = ("Q5_K：独显优先，解码器约 1.47 GB。"
                  if quantization == "q5_k" else
                  "Q4_K：集显／低显存可尝试，解码器约 1.28 GB。")
        advice += "共用 INT4 CPU 编码器。"
    status = (f"文件齐全（{total} 个，可校验）" if not missing else
              f"模型未就绪，缺少或为空的文件：{len(missing)} / {total}")
    return {
        "missing": _json_safe(missing[:30]),
        "total": total, "status": status, "advice": "建议：" + advice,
        "level": "success" if not missing else "danger",
    }


def _runtime_base_dir():
    if sys.platform == "darwin":
        from core.tools.llama_runtime import default_runtime_base

        return default_runtime_base()
    return Path(ROOT) / "core" / "server" / "engines" / "llama"


def _runtime_status(model_type):
    if _model_key(model_type) not in GGUF_MODELS:
        return {"summary": "当前模型无需该运行库", "level": "hint",
                "needs_repair": False, "fatal": False}
    from core.tools.llama_runtime import verify_llama_runtime

    report = verify_llama_runtime(_runtime_base_dir())
    level = ("danger" if report.fatal else
             "field" if report.needs_repair or report.warnings else "success")
    return {
        "summary": report.summary, "level": level,
        "needs_repair": bool(report.needs_repair),
        "fatal": bool(report.fatal),
        "warnings": _json_safe(report.warnings),
    }


def _audio_devices(refresh=False):
    if refresh:
        try:
            import sounddevice as sd

            sd._terminate()
            sd._initialize()
        except Exception:
            pass
    devices = physical_input_devices()
    mapping = [{"label": DEFAULT_MIC, "device": None}]
    labels = {DEFAULT_MIC}
    for device in devices:
        name = " ".join(str(device["name"]).split())
        label = name
        if label in labels:
            label = f"{name} ({device['hostapi']})"
        labels.add(label)
        mapping.append({"label": label, "device": _json_safe(device)})
    return mapping


class _BridgeScheduler:
    """给 headless 的 VoiceCapture 提供最小 after/after_cancel 调度器。"""

    def __init__(self):
        self._condition = threading.Condition()
        self._jobs = {}
        self._next = 0
        threading.Thread(target=self._run, name="bridge-scheduler", daemon=True).start()

    def after(self, milliseconds, callback):
        with self._condition:
            self._next += 1
            ident = self._next
            self._jobs[ident] = (time.monotonic() + max(0, milliseconds) / 1000.0,
                                 callback)
            self._condition.notify()
            return ident

    def after_cancel(self, ident):
        with self._condition:
            self._jobs.pop(ident, None)

    def _run(self):
        while True:
            try:
                with self._condition:
                    while not self._jobs:
                        self._condition.wait()
                    ident, (when, _callback) = min(
                        self._jobs.items(), key=lambda item: item[1][0])
                    delay = when - time.monotonic()
                    if delay > 0:
                        self._condition.wait(delay)
                        continue
                    callback = self._jobs.pop(ident)[1]
                try:
                    callback()
                except Exception:
                    traceback.print_exc(file=sys.stderr)
            except Exception:
                traceback.print_exc(file=sys.stderr)
                time.sleep(0.05)


class _VoiceBridge:
    """把 Tk 使用过的 VoiceCapture 采集状态机接到 Electron 事件上。"""

    def __init__(self, bridge):
        self.bridge = bridge
        self.scheduler = _BridgeScheduler()
        self.capture = None
        self.mode = None
        self.pending = None

    def _status(self, text):
        self.bridge.event("voice_status", text=str(text), mode=self.mode)

    def _on_recording(self, active):
        self.bridge.event("voice_recording", active=bool(active))

    def _on_captured(self, audio):
        import numpy as np

        audio = np.asarray(audio, dtype=np.float32)
        if self.mode == "test":
            self._finish_test(audio)
            return
        self.pending = audio
        duration = audio.size / 16000
        peak = float(np.max(np.abs(audio))) if audio.size else 0.0
        self.bridge.event("voice_captured", mode=self.mode,
                          duration=round(duration, 2),
                          peak=round(peak, 3), low_volume=peak < 0.05)

    def _finish_test(self, audio):
        from core.client.voice_phrase.storage import VoicePhraseStore
        from core.client.voice_phrase.matcher import (
            DEFAULT_THRESHOLD, best_candidates, match_phrases)
        from config_client import ClientConfig as Config

        try:
            templates = VoicePhraseStore().templates()
            threshold = float(getattr(Config, "voice_phrase_threshold",
                                      DEFAULT_THRESHOLD) or DEFAULT_THRESHOLD)
            matches = match_phrases(audio, templates, threshold=threshold)
            phrases = len({tpl.text for tpl in templates})
            summary = f"{phrases} 个短语 / {len(templates)} 份样本"
            if matches:
                matches.sort(key=lambda item: item.score)
                text = matches[0].text
                matched = "、".join(f"「{item.text}」（{item.score:.2f}）"
                                    for item in matches)
                self.bridge.event(
                    "voice_test_result", matched=True, text=text,
                    message=f"命中 {matched}，阈值 {threshold:.2f}，已填入测试原文")
                return
            closest = best_candidates(audio, templates)
            if closest:
                top = closest[0]
                message = (f"未命中：最接近「{top.text}」{top.score:.2f}，"
                           f"阈值 {threshold:.2f}（{summary}，可再次按住录音键重试）")
            else:
                message = f"未命中（{summary}，阈值 {threshold:.2f}）"
            self.bridge.event("voice_test_result", matched=False, message=message)
        except Exception as exc:
            self.bridge.event("voice_test_result", matched=False,
                              message=f"匹配失败：{exc}")

    def start(self, mode="panel", device=None):
        from core.client.voice_phrase.storage import VoicePhraseStore
        from core.desktop_voice_phrases import VoiceCapture, recording_shortcut

        if mode == "test":
            if not VoicePhraseStore().templates():
                return {"ok": False, "message": "还没有语音短语",
                        "detail": "请先在「语音短语」页录制短语，再回来测试。"}
        if self.capture is None:
            self.capture = VoiceCapture(self.scheduler, device=device,
                                        on_recording=self._on_recording)
        else:
            self.capture.device = device
        shortcut = recording_shortcut()
        self.mode = mode
        ok = self.capture.arm(shortcut, owner=mode, status=self._status,
                              captured=self._on_captured)
        if not ok:
            self.mode = None
        return {"ok": bool(ok), "shortcut": shortcut}

    def stop(self):
        if self.capture is not None:
            self.capture.disarm()
        self.mode = None

    def discard_pending(self):
        self.pending = None
        if self.capture is not None:
            self.capture.discard()

    def save_pending(self, text):
        import numpy as np
        from core.client.voice_phrase.storage import VoicePhraseStore
        from core.desktop_voice_phrases import (
            MAX_PHRASES, MAX_SECONDS, MIN_SECONDS, SAMPLE_RATE)

        text = str(text or "").strip()
        if not text:
            raise ValueError("请填写这段语音对应的文字。")
        if self.pending is None or not self.pending.size:
            raise ValueError("请先按录音键录制一段语音。")
        duration = self.pending.size / SAMPLE_RATE
        if not (MIN_SECONDS <= duration <= MAX_SECONDS + 0.2):
            raise ValueError(
                f"语音需在 {MIN_SECONDS:.1f}~{MAX_SECONDS:.1f} 秒之间"
                f"（当前 {duration:.1f} 秒）。")
        store = VoicePhraseStore()
        if store.find_by_text(text) is None and len(store.load()) >= MAX_PHRASES:
            raise ValueError(f"最多录入 {MAX_PHRASES} 条短语。")
        item = store.add(text, [self.pending])
        self.pending = None
        if self.capture is not None:
            self.capture.discard()
        count = len(item.get("samples") or []) if isinstance(item, dict) else 1
        return {"ok": True, "count": count, "text": text}


class Bridge:
    def __init__(self):
        self._write_lock = threading.Lock()
        self._tasks = {}
        self._task_lock = threading.Lock()
        self._voice = None
        self._hotword_corrector = None
        self._hotword_source = None
        self._update_state = update_checker.read_state()
        self._update_info = None
        self._update_checking = False
        self._voice_warmed = False

    def _warm_voice_modules(self):
        if self._voice_warmed:
            return
        self._voice_warmed = True
        try:
            import core.desktop_voice_phrases  # noqa: F401
            from core.client.voice_phrase import matcher  # noqa: F401
            from core.client.voice_phrase.storage import VoicePhraseStore  # noqa: F401
        except Exception:
            pass

    def send(self, message):
        text = json.dumps(_json_safe(message), ensure_ascii=False)
        with self._write_lock:
            try:
                sys.stdout.write(text + "\n")
                sys.stdout.flush()
            except (BrokenPipeError, OSError):
                os._exit(0)

    def reply(self, request_id, result):
        self.send({"id": request_id, "ok": True, "result": result})

    def fail(self, request_id, message, code="error"):
        self.send({"id": request_id, "ok": False, "error": str(message),
                   "code": code})

    def event(self, name, **data):
        self.send({"event": name, **data})

    # ------------------------------------------------------------------ 基础状态
    def cmd_bootstrap(self, **_):
        config = load_config()
        info_items = [
            {"key": key, "label": MODEL_CHOICES[key],
             "advice": MODEL_INFO.get(key, {}).get("advice", "")}
            for key in MODEL_CHOICES
        ]
        return {
            "version": APP_VERSION,
            "app_title": gui_launcher.APP_TITLE,
            "paths": {
                "data_dir": str(DATA_DIR), "app_dir": str(APP_DIR),
                "root": str(ROOT), "config": str(CONFIG),
                "models": str(MODEL_ROOT),
            },
            "config": config,
            "model_choices": info_items,
            "model_status": _model_status(config["model_type"],
                                          config["qwen_quantization"]),
            "runtime_status": _runtime_status(config["model_type"]),
            "audio_devices": _json_safe(_audio_devices()),
            "platform": sys.platform,
        }

    def cmd_save_config(self, **params):
        data = _config_payload(params.get("config", params))
        _write_config(data)
        return load_config()

    def cmd_refresh_model(self, model_type, qwen_quantization="q5_k", **_):
        return {
            "model_status": _model_status(model_type, qwen_quantization),
            "runtime_status": _runtime_status(model_type),
        }

    def cmd_get_audio_devices(self, refresh=False, **_):
        return _json_safe(_audio_devices(bool(refresh)))

    def cmd_validate_start(self, model_type, qwen_quantization="q5_k", **_):
        key = _model_key(model_type)
        if key == "openai_api":
            return {"ok": True}
        model = _model_status(key, qwen_quantization)
        if model["missing"]:
            return {"ok": False, "kind": "model",
                    "message": "模型未安装",
                    "detail": "当前选择：" + MODEL_INFO[key]["label"] +
                              "\n\n缺少以下文件：\n" +
                              "\n".join(model["missing"][:20]),
                    "missing": model["missing"]}
        if key in GGUF_MODELS:
            runtime = _runtime_status(key)
            if runtime["fatal"]:
                return {"ok": False, "kind": "runtime",
                        "message": "推理运行库异常", "detail": runtime["summary"]}
        return {"ok": True}

    def cmd_pick_port(self, base_port=6016, attempts=20, **_):
        return gui_launcher.pick_free_port(int(base_port), int(attempts))

    def cmd_audio_folder(self, **_):
        from core.client.audio.file_manager import audio_folder

        folder = audio_folder(DATA_DIR)
        Path(folder).mkdir(parents=True, exist_ok=True)
        return str(folder)

    def cmd_detect_hardware(self, **_):
        from core.hardware_info import detect_hardware, format_hardware

        info = detect_hardware()
        return {
            "text": format_hardware(info),
            "recommendation": _json_safe(info.get("recommendation")),
            "raw": _json_safe(info),
        }

    def cmd_test_api(self, payload=None, **params):
        values = dict(payload or params)
        from core.api_transcription_config import validate_api_settings

        base_url, model, timeout = validate_api_settings(
            values.get("asr_api_base_url", ""),
            values.get("asr_api_model", ""),
            values.get("asr_api_timeout", 60),
            bool(values.get("asr_api_allow_http")),
        )
        import numpy as np
        from core.server.engines.openai_asr import APIConfig, OpenAIASREngine

        engine = OpenAIASREngine(APIConfig(
            base_url=base_url, model=model,
            api_key=values.get("asr_api_key", ""), timeout=timeout,
            allow_http=bool(values.get("asr_api_allow_http")),
        ))
        stream = engine.create_stream()
        stream.accept_waveform(16000, np.zeros(16000, dtype="float32"))
        engine.decode_stream(stream)
        text = (stream.result.text or "").strip()
        return {"ok": True,
                "message": f"连接成功，服务返回了 {len(text)} 个字符。"}

    # ------------------------------------------------------------------ 热词与短语
    def cmd_hotword_read(self, **_):
        files = {}
        for name in ("hot.txt", "hot-rule.txt"):
            path = Path(CONFIG).parent / name
            try:
                files[name] = path.read_text(encoding="utf-8")
            except OSError:
                files[name] = ""
        return {"files": files}

    def cmd_hotword_write(self, name, content, expected=None, **_):
        if name not in ("hot.txt", "hot-rule.txt"):
            raise ValueError("不支持的热词文件")
        path = Path(CONFIG).parent / name
        if expected is not None:
            try:
                current = path.read_text(encoding="utf-8")
            except OSError:
                current = ""
            if current != expected:
                return {"ok": False, "conflict": True,
                        "message": "文件已被其他程序修改，请重新加载后编辑。"}
        if name == "hot-rule.txt":
            from core.hotword_rules import parse_rules

            parse_rules(content)
        path.write_text(content, encoding="utf-8")
        return {"ok": True}

    @staticmethod
    def _literal_rows(content):
        from core.hotword_rules import literal_rule

        rows = []
        for index, line in enumerate(str(content or "").splitlines()):
            try:
                pair = literal_rule(line)
            except (ValueError, KeyError, TypeError):
                continue
            if pair is not None:
                rows.append({"index": index, "source": pair[0], "target": pair[1]})
        return rows

    def cmd_hotword_rule_rows(self, content="", **_):
        return self._literal_rows(content)

    def cmd_hotword_rule_mutate(self, content="", action="add", index=None,
                                source="", target="", **_):
        """只改前端传来的文本缓冲，由“保存当前页”统一写盘。"""
        from core.hotword_rules import encode_literal, literal_rule

        lines = str(content or "").splitlines()
        if action == "delete":
            if not isinstance(index, int) or not (0 <= index < len(lines)):
                raise ValueError("请选择要删除的条目。")
            del lines[index]
        else:
            if action not in ("add", "change"):
                raise ValueError("未知的编辑操作")
            if action == "change" and (
                    not isinstance(index, int) or not (0 <= index < len(lines))):
                raise ValueError("请选择要修改的条目。")
            source = str(source or "")
            target = str(target or "")
            if not source.strip():
                raise ValueError("请填写识别出的原词。")
            line = encode_literal(source, target)
            for number, existing in enumerate(lines):
                if action == "change" and number == index:
                    continue
                try:
                    pair = literal_rule(existing)
                except (ValueError, KeyError, TypeError):
                    continue
                if pair and pair[0] == source:
                    raise ValueError("原词已存在，请使用不同的原词。")
            if action == "add":
                lines.append(line)
            else:
                lines[index] = line
        new_content = "\n".join(lines) + ("\n" if lines else "")
        return {"content": new_content, "rows": self._literal_rows(new_content)}

    def cmd_hotword_preview(self, text="", hot="", rule="", **_):
        """用旧窗口相同的“音素热词 → 正则规则”顺序试算替换结果。"""
        from core.hotword_rules import parse_rules
        from core.client.hotword.hot_phoneme import PhonemeCorrector

        source = str(hot or "")
        if self._hotword_corrector is None or self._hotword_source != source:
            corrector = PhonemeCorrector()
            corrector.update_hotwords(source)
            self._hotword_corrector = corrector
            self._hotword_source = source
        try:
            result = self._hotword_corrector.correct(str(text or "")).text
            for pattern, replacement in parse_rules(str(rule or "")):
                result = pattern.sub(replacement, result)
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError(str(exc))
        return {"text": result}

    def cmd_voice_phrase_list(self, **_):
        try:
            from core.client.voice_phrase.storage import VoicePhraseStore
            from core.desktop_voice_phrases import _read_audio

            store = VoicePhraseStore()
            merged = store.merge_duplicates()
            items = store.load()
            result = []
            for item in items:
                duration = 0.0
                for name in item.get("samples") or []:
                    try:
                        audio, rate = _read_audio(store.base_dir / name)
                        duration += audio.size / rate
                    except Exception:
                        continue
                result.append({
                    "id": item.get("id"), "text": item.get("text", ""),
                    "created_at": item.get("created_at", ""),
                    "samples": len(item.get("samples") or []),
                    "duration": round(duration, 1),
                })
        except Exception as exc:
            return {"ok": False, "message": str(exc), "items": []}
        return {"ok": True, "items": result, "merged": merged}

    def cmd_voice_phrase_delete(self, phrase_id, **_):
        from core.client.voice_phrase.storage import VoicePhraseStore

        return {"ok": VoicePhraseStore().remove(str(phrase_id))}

    def _voice_bridge(self):
        if self._voice is None:
            self._voice = _VoiceBridge(self)
        return self._voice

    @staticmethod
    def _voice_device():
        try:
            from config_client import ClientConfig as Config
            from core.audio_devices import resolve_capture_device

            return resolve_capture_device(getattr(Config, "audio_device", None)), ""
        except Exception as exc:
            return None, f"所选麦克风不可用（{exc}），已回退系统默认"

    def cmd_voice_capture_start(self, mode="panel", **_):
        if mode not in ("panel", "test"):
            raise ValueError("未知的录音模式")
        device, warning = self._voice_device()
        result = self._voice_bridge().start(mode, device)
        result["device_warning"] = warning
        return result

    def cmd_voice_device_info(self, **_):
        device, warning = self._voice_device()
        name = ""
        try:
            import sounddevice as sd

            index = device if device is not None else sd.default.device[0]
            if index is not None and index >= 0:
                name = str(sd.query_devices(index)["name"]).strip()
        except Exception:
            pass
        text = f"当前麦克风：{name or '系统默认'}"
        if warning:
            text += f"（{warning}）"
        return {"text": text}

    def cmd_voice_capture_stop(self, **_):
        if self._voice is not None:
            self._voice.stop()
        return {"ok": True}

    def cmd_voice_pending_save(self, text="", **_):
        return self._voice_bridge().save_pending(text)

    def cmd_voice_pending_play(self, **_):
        if self._voice is None or self._voice.pending is None:
            raise ValueError("没有可试听的录音。")
        from core.desktop_voice_phrases import play_audio

        play_audio(self._voice.pending)
        return {"ok": True}

    def cmd_voice_pending_discard(self, **_):
        if self._voice is not None:
            self._voice.discard_pending()
        return {"ok": True}

    def cmd_voice_phrase_play(self, phrase_id, **_):
        import numpy as np
        from core.client.voice_phrase.storage import VoicePhraseStore
        from core.desktop_voice_phrases import _read_audio, play_audio

        store = VoicePhraseStore()
        item = next((row for row in store.load()
                     if row.get("id") == phrase_id), None)
        if item is None:
            raise ValueError("找不到语音短语。")
        chunks = []
        for name in item.get("samples") or []:
            audio, rate = _read_audio(store.base_dir / name)
            chunks.append(audio)
            chunks.append(np.zeros(int(rate * 0.25), dtype=np.float32))
        if not chunks:
            raise ValueError("这条短语没有可播放的录音。")
        play_audio(np.concatenate(chunks))
        return {"ok": True}

    # ------------------------------------------------------------------ 长任务
    def _start_task(self, task, body):
        with self._task_lock:
            if task in self._tasks:
                raise RuntimeError("已有同类任务在运行")
            cancel = threading.Event()
            self._tasks[task] = cancel

        def progress(label, done, total):
            self.event("task_progress", task=task, label=str(label),
                       done=done, total=total)

        def worker():
            try:
                result = body(progress, cancel)
            except Exception as exc:
                name = type(exc).__name__
                if name == "DownloadCancelled":
                    self.event("task_done", task=task,
                               message="下载已取消，已完成的文件保留")
                elif isinstance(exc, PermissionError):
                    self.event("task_error", task=task,
                               message="安装目录不可写，请安装到当前用户有写入权限的目录。")
                else:
                    self.event("task_error", task=task, message=str(exc))
            else:
                if isinstance(result, dict):
                    payload = dict(result)
                    payload.setdefault("message", "")
                else:
                    payload = {"message": str(result)}
                self.event("task_done", task=task, **payload)
            finally:
                with self._task_lock:
                    self._tasks.pop(task, None)

        threading.Thread(target=worker, daemon=True).start()
        return {"started": True}

    def cmd_download_model(self, model_type, qwen_quantization="q5_k", **_):
        key = _model_key(model_type)
        if key == "openai_api":
            raise ValueError("OpenAI API 模式无需下载模型")
        from core.model_download import download_model

        def body(progress, cancel):
            progress("正在连接 ModelScope...", 0, 0)
            download_model(key, MODEL_ROOT, progress, cancel, qwen_quantization)
            return "模型下载并校验完成，可以启动"

        return self._start_task("model", body)

    def cmd_repair_runtime(self, **_):
        from core.tools.llama_runtime import download_llama_runtime

        def body(progress, cancel):
            progress("正在连接 GitHub...", 0, 0)
            return download_llama_runtime(
                ROOT, progress, cancel, base_dir=_runtime_base_dir())

        return self._start_task("runtime", body)

    def cmd_cancel_task(self, task, **_):
        with self._task_lock:
            cancel = self._tasks.get(task)
        if cancel is not None:
            cancel.set()
            return {"ok": True}
        return {"ok": False}

    def _release_payload(self, info):
        installed = bool(getattr(sys, "frozen", False)
                         and (Path(APP_DIR) / "installed.flag").is_file())
        return {
            "found": True,
            "current_version": APP_VERSION,
            "version": info.version, "tag": info.tag,
            "notes": info.notes, "page_url": info.page_url,
            "published_at": info.published_at,
            "installer_name": info.installer_name,
            "installer_size": info.installer_size,
            "can_install": bool(info.can_install),
            "installable": bool(info.can_install and installed),
        }

    def _perform_update_check(self, manual):
        state = update_checker.read_state()
        self._update_state = state
        if not manual and not update_checker.should_check(state):
            return {"found": False, "not_due": True}
        try:
            info = update_checker.fetch_latest_release(APP_VERSION)
        except Exception:
            update_checker.mark_attempted(state)
            update_checker.write_state(state)
            raise
        if info is None:
            update_checker.mark_checked(state)
            update_checker.write_state(state)
            self._update_info = None
            return {"found": False}
        update_checker.mark_checked(state, info.version)
        update_checker.write_state(state)
        if update_checker.is_skipped(state, info.version):
            self._update_info = None
            return {"found": False, "skipped": True, "version": info.version}
        self._update_info = info
        return self._release_payload(info)

    def cmd_check_update(self, manual=False, **_):
        # 自动检查走后台：网络慢时不能堵住同一条 stdin 上的语音/模型设置请求。
        if manual:
            return self._perform_update_check(True)
        if self._update_checking:
            return {"started": False}
        try:
            if not update_checker.should_check(update_checker.read_state()):
                return {"found": False, "not_due": True}
        except Exception:
            return {"found": False, "not_due": True}
        self._update_checking = True

        def worker():
            try:
                result = self._perform_update_check(False)
            except Exception as exc:
                self.event("update_check_error", message=str(exc))
            else:
                self.event("update_check_result", **result)
            finally:
                self._update_checking = False

        threading.Thread(target=worker, daemon=True).start()
        return {"started": True}

    def cmd_update_download(self, **_):
        info = self._update_info
        if info is None:
            raise ValueError("更新信息已失效，请重新检查更新。")

        def body(progress, cancel):
            path = update_checker.download_installer(info, progress, cancel)
            return {"message": f"安装包已下载并校验：{Path(path).name}",
                    "installer": str(path)}

        return self._start_task("update", body)

    def cmd_update_skip(self, version=None, **_):
        info = self._update_info
        version = version or (info.version if info is not None else "")
        if not version:
            raise ValueError("没有可跳过的版本。")
        state = update_checker.read_state()
        state["skipped_version"] = version
        update_checker.write_state(state)
        self._update_state = state
        return {"ok": True}

    def cmd_update_prepare_install(self, installer, app_exe, log_file=None, **_):
        if os.name != "nt":
            raise ValueError("当前系统不支持自动安装，请手动运行下载的安装包。")
        script = update_checker.create_install_script(
            installer, app_exe, log_file)
        return {"script": str(script)}

    # ------------------------------------------------------------------ 数据目录
    def cmd_change_data_dir(self, target, move=False, **_):
        from core.runtime_paths import default_data_directory, write_pointer
        from core.tools.data_migration import move_data, validate_target

        target_path = Path(target).expanduser().resolve()
        error = validate_target(DATA_DIR, target_path, app_dir=APP_DIR)
        if error:
            raise ValueError(error)
        failed = []
        if move:
            report = move_data(DATA_DIR, target_path)
            failed = list(report.get("failed") or [])
        folders = {APP_DIR, default_data_directory(APP_DIR)}
        write_pointer(target_path, sorted(folders))
        return {"ok": True, "target": str(target_path), "failed": failed}

    def dispatch(self, message):
        request_id = message.get("id")
        method = str(message.get("method") or "")
        params = message.get("params") or {}
        if not method.startswith("cmd_") and not hasattr(self, "cmd_" + method):
            self.fail(request_id, "未知方法：" + method, "unknown_method")
            return
        try:
            result = getattr(self, "cmd_" + method)(**params)
            self.reply(request_id, result)
            if method == "bootstrap":
                threading.Thread(target=self._warm_voice_modules,
                                 daemon=True).start()
        except ValueError as exc:
            self.fail(request_id, exc)
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            self.fail(request_id, exc)


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    bridge = Bridge()
    try:
        for raw in sys.stdin:
            if not raw.strip():
                continue
            try:
                message = json.loads(raw)
            except ValueError:
                continue
            bridge.dispatch(message)
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
