"""Electron Python 桥接进程的协议回归（不启动 Electron 窗口）。"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class BridgeProcess:
    def __init__(self, data_dir):
        env = os.environ.copy()
        env.update({
            "SAI_DATA_DIR": str(data_dir),
            "PYTHONIOENCODING": "utf-8",
        })
        self.process = subprocess.Popen(
            [sys.executable, str(ROOT / "sai.py"), "--bridge"],
            cwd=str(data_dir), env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, encoding="utf-8",
            errors="replace", bufsize=1,
        )
        self.counter = 0
        self.events = []

    def request(self, method, params=None):
        self.counter += 1
        request_id = self.counter
        self.process.stdin.write(json.dumps(
            {"id": request_id, "method": method, "params": params or {}}))
        self.process.stdin.write("\n")
        self.process.stdin.flush()
        while True:
            line = self.process.stdout.readline()
            if not line:
                stderr = self.process.stderr.read()
                raise RuntimeError("bridge exited: " + stderr[-1200:])
            message = json.loads(line)
            if message.get("id") == request_id:
                if not message.get("ok"):
                    raise ValueError(message.get("error") or "bridge error")
                return message["result"]
            self.events.append(message)

    def close(self):
        try:
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
        for stream in (self.process.stdout, self.process.stderr):
            try:
                stream.close()
            except OSError:
                pass


class ElectronBridgeTests(unittest.TestCase):
    def test_bootstrap_save_config_preserves_extra_keys_and_defaults(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "config_gui.json").write_text(json.dumps({
                "model_type": "fun_asr_nano",
                "threshold": 0.3,
                "custom_keep": "yes",
            }), encoding="utf-8")
            bridge = BridgeProcess(root)
            try:
                boot = bridge.request("bootstrap")
                config = boot["config"]
                self.assertEqual(config["threshold"], 0.3)
                self.assertEqual(config["custom_keep"], "yes")
                self.assertEqual(config["qwen_quantization"], "q5_k")
                self.assertTrue(config["shortcuts"][0]["suppress"])
                self.assertEqual(len(boot["model_choices"]), 5)
                self.assertEqual(Path(boot["paths"]["data_dir"]), root)

                config["threshold"] = 0.45
                saved = bridge.request("save_config", {"config": config})
                self.assertEqual(saved["threshold"], 0.45)
                written = json.loads(
                    (root / "config_gui.json").read_text(encoding="utf-8"))
                self.assertEqual(written["custom_keep"], "yes")
                self.assertEqual(written["close_action"], "ask")
                self.assertEqual(written["shortcuts"][0]["key"], "caps_lock")

                config["threshold"] = "not-a-number"
                with self.assertRaises(ValueError):
                    bridge.request("save_config", {"config": config})
            finally:
                bridge.close()

    def test_hotword_read_write_and_conflict(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bridge = BridgeProcess(root)
            try:
                initial = bridge.request("hotword_read")
                # 新数据目录会从安装目录复制初始热词，因此这里只要求能读取。
                self.assertIsInstance(initial["files"]["hot.txt"], str)
                self.assertIsInstance(initial["files"]["hot-rule.txt"], str)
                result = bridge.request("hotword_write", {
                    "name": "hot.txt", "content": "测试词\n",
                    "expected": initial["files"]["hot.txt"],
                })
                self.assertTrue(result["ok"])
                self.assertEqual((root / "hot.txt").read_text(encoding="utf-8"),
                                 "测试词\n")
                conflict = bridge.request("hotword_write", {
                    "name": "hot.txt", "content": "x\n", "expected": "旧内容",
                })
                self.assertFalse(conflict["ok"])
                self.assertTrue(conflict["conflict"])
                self.assertEqual((root / "hot.txt").read_text(encoding="utf-8"),
                                 "测试词\n")
            finally:
                bridge.close()

    def test_pick_port_skips_occupied_port(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = BridgeProcess(Path(directory))
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.bind(("0.0.0.0", 0))
            sock.listen(1)
            occupied = sock.getsockname()[1]
            try:
                port = bridge.request("pick_port", {
                    "base_port": occupied, "attempts": 20,
                })
                self.assertIsInstance(port, int)
                self.assertNotEqual(port, occupied)
                self.assertGreater(port, occupied)
                self.assertLessEqual(port, occupied + 20)
            finally:
                sock.close()
                bridge.close()

    def test_hotword_rule_table_mutations_operate_on_text_buffer(self):
        with tempfile.TemporaryDirectory() as directory:
            bridge = BridgeProcess(Path(directory))
            try:
                content = "# 注释\n毫安时 = mAh\nfoo.* = bar\n"
                rows = bridge.request("hotword_rule_rows", {"content": content})
                self.assertEqual(rows, [{"index": 1, "source": "毫安时",
                                         "target": "mAh"}])
                added = bridge.request("hotword_rule_mutate", {
                    "content": content, "action": "add", "index": None,
                    "source": "新词", "target": "新值",
                })
                self.assertIn('"from": "新词"', added["content"])
                self.assertEqual(len(added["rows"]), 2)
                changed = bridge.request("hotword_rule_mutate", {
                    "content": added["content"], "action": "change",
                    "index": added["rows"][0]["index"],
                    "source": "毫安时", "target": "毫安",
                })
                self.assertIn('"to": "毫安"', changed["content"])
                deleted = bridge.request("hotword_rule_mutate", {
                    "content": changed["content"], "action": "delete",
                    "index": changed["rows"][0]["index"],
                })
                self.assertEqual(len(deleted["rows"]), 1)
                with self.assertRaises(ValueError):
                    bridge.request("hotword_rule_mutate", {
                        "content": deleted["content"], "action": "add",
                        "index": None, "source": "新词", "target": "重复",
                    })
            finally:
                bridge.close()

    def test_voice_pending_validation_and_save_uses_temp_store(self):
        import numpy as np
        import desktop_bridge
        from unittest.mock import Mock, patch
        from core.client.voice_phrase.storage import VoicePhraseStore

        with tempfile.TemporaryDirectory() as directory:
            store = VoicePhraseStore(Path(directory) / "voice-phrases")
            voice = desktop_bridge._VoiceBridge(Mock())
            with patch("core.client.voice_phrase.storage.VoicePhraseStore",
                       return_value=store):
                with self.assertRaises(ValueError):
                    voice.save_pending("没有录音")
                voice.pending = np.ones(int(16000 * 0.8), dtype=np.float32) * 0.05
                with self.assertRaises(ValueError):
                    voice.save_pending("")
                result = voice.save_pending("测试短语")
                self.assertTrue(result["ok"])
                self.assertEqual(len(store.load()), 1)
                self.assertEqual(store.load()[0]["text"], "测试短语")
                self.assertIsNone(voice.pending)

    def test_release_payload_declares_installer_metadata(self):
        import desktop_bridge
        from core.update_checker import ReleaseInfo

        info = ReleaseInfo(
            version="9.9.9", tag="v9.9.9", name="", notes="说明",
            page_url="https://example.invalid/release",
            installer_name="sai-desktop-win-x64.exe",
            installer_url="https://example.invalid/sai.exe",
            installer_size=1024, installer_sha256="a" * 64,
            published_at="2026-01-01T00:00:00Z",
        )
        payload = desktop_bridge.Bridge()._release_payload(info)
        self.assertTrue(payload["found"])
        self.assertEqual(payload["installer_name"], "sai-desktop-win-x64.exe")
        self.assertIn("installable", payload)
        self.assertIn("installer_size", payload)

    def test_update_check_download_and_skip_with_mocked_release(self):
        import time
        from unittest.mock import patch
        import desktop_bridge
        from core.update_checker import ReleaseInfo

        info = ReleaseInfo(
            version="9.9.9", tag="v9.9.9", name="", notes="更新说明",
            page_url="https://example.invalid/release",
            installer_name="sai-desktop-win-x64.exe",
            installer_url="https://example.invalid/sai.exe",
            installer_size=10, installer_sha256="a" * 64,
            published_at="2026-01-01T00:00:00Z",
        )
        bridge = desktop_bridge.Bridge()
        messages = []
        bridge.send = lambda message: messages.append(message)
        written = []
        checker = desktop_bridge.update_checker

        def progress(label, done, total):
            return None

        with patch.object(checker, "read_state", return_value={}), \
                patch.object(checker, "write_state",
                             side_effect=lambda state: written.append(dict(state))), \
                patch.object(checker, "should_check", return_value=True), \
                patch.object(checker, "fetch_latest_release", return_value=info):
            payload = bridge.cmd_check_update(manual=True)
            self.assertTrue(payload["found"])
            self.assertEqual(payload["version"], "9.9.9")
            self.assertEqual(payload["installer_name"], info.installer_name)
            self.assertIn("9.9.9", written[-1].get("last_seen_version", ""))
            self.assertEqual(written[-1]["last_seen_version"], "9.9.9")

            with patch.object(
                    checker, "download_installer",
                    side_effect=lambda release, cb, cancel: (
                        cb("正在下载", 5, 10), "C:/updates/sai-desktop-win-x64.exe")[1]
            ):
                started = bridge.cmd_update_download()
                self.assertTrue(started["started"])
                done = None
                deadline = time.time() + 5
                while time.time() < deadline and done is None:
                    done = next((msg for msg in messages
                                 if msg.get("event") == "task_done"
                                 and msg.get("task") == "update"), None)
                    time.sleep(0.02)
                self.assertIsNotNone(done)
                self.assertEqual(
                    done["installer"], "C:/updates/sai-desktop-win-x64.exe")

            bridge.cmd_update_skip("9.9.9")
            self.assertEqual(written[-1]["skipped_version"], "9.9.9")


if __name__ == "__main__":
    unittest.main()
