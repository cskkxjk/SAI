# SAI

![SAI 界面演示](assets/demo.png)

> **按住快捷键说话，松开就上屏。** 默认快捷键是 CapsLock，可在界面里自由改键。

SAI 是一个**离线语音输入工具**：把你说的话变成文字，直接输入到当前窗口。它也支持文件转录、热词纠错和 LLM 角色，支持 Windows 与 macOS。

**[下载最新版](https://github.com/cskkxjk/SAI/releases/latest)** · [常见问题](docs/常见问题.md) · [更新日志](docs/CHANGELOG.md)

## 它能做什么

- **离线听写**：默认识别在本机完成，不需要联网，录音不上传。
- **按住就说**：支持按住说话和单击开始/停止两种方式，快捷键可以自由修改。
- **难词纠错**：人名、专业术语、英文品牌可以加入热词；也能设置「说一句，替换成固定文字」。
- **文件转字幕**：把音频或视频文件拖到 `SAI.exe` 上，生成 `.srt`、`.txt` 和 `.json`（需要 FFmpeg）。
- **可选 AI 能力**：支持 LLM 角色润色、翻译，以及 OpenAI 兼容的语音转写 API。
- **更新方便**：启动后自动检查新版本；Windows 安装版可在应用内下载并安装更新。

## 下载与安装

到 [Releases](https://github.com/cskkxjk/SAI/releases/latest) 下载最新版本，同一页面的 `SHA256SUMS.txt` 可用来校验文件。

| 系统 | 推荐下载 | 其他 |
| --- | --- | --- |
| Windows 10/11（64 位） | `sai-desktop-win-x64.exe` 安装版 | `sai-desktop-win-x64.zip` 便携版；`sai-client-win-x64.zip` 仅客户端 |
| macOS 13.3+（Intel） | `sai-desktop-macos-x64.dmg` | 同名的 `.zip` |
| macOS 13.3+（Apple Silicon） | `sai-desktop-macos-arm64.dmg` | 同名的 `.zip` |

macOS 资产以 Release 页面实际提供的文件为准。Linux 暂未适配和打包。

**Windows**：双击安装包，按向导操作。默认安装到 `%LOCALAPPDATA%\Programs\SAI`，个人数据（配置、热词、日志、录音和日记）默认放在 `%LOCALAPPDATA%\SAI`，安装时可以修改数据目录。更新和卸载不会删除这些个人数据。安装包未做代码签名，SmartScreen 可能提示，请确认文件来自本项目的 Releases 页面。

**Windows 便携版**：把 `.zip` 解压到可写目录，运行其中的 `SAI.exe`；配置、热词和模型默认保存在该目录。安装版和便携版不要同时运行。`sai-client-win-x64.zip` 只包含客户端，需要配合服务端使用，一般用户直接选安装版即可。

**macOS**：打开 `.dmg`，把 SAI 拖进「应用程序」。应用为 ad-hoc 签名，首次打开需要右键 SAI 图标，选择「打开」。

> **安装包不包含模型。** 首次使用时在界面里按需下载，详见下面的「三步开始用」。
>
> Electron 桌面窗口目前仅 Windows 提供；macOS 仍使用原来的 Tk 窗口。

## 三步开始用

1. 打开 SAI，在「识别设置」中选择「识别模型」，点击「下载模型」，等待下载和校验完成。
2. 在「录音设备」中选择麦克风；如果列表里没有你的设备，点击「刷新设备」。
3. 点击「保存并启动」。把光标放在要输入的窗口里，按住 `CapsLock` 说话，松开后文字就会上屏。

启动后窗口会隐藏到托盘。**双击托盘图标**可以重新打开配置，**右键托盘图标**可以退出程序。

> 第一次使用？看看[安装与使用详解](docs/安装与使用详解.md)，里面有模型、麦克风、数据目录等详细说明。

## 该选哪个模型？

| 模型 | 特点 | 适合 |
| --- | --- | --- |
| **Fun-ASR-Nano** | 准确率和速度均衡，可用显卡加速 | 日常使用（安装包默认） |
| **SenseVoice-Small** | 速度快、占用低，CPU 也能流畅运行 | 普通电脑、短句输入 |
| **Qwen3-ASR** | 准确率最高、支持更多语言，但更慢、更占显存 | 有独立显卡、追求准确率 |
| **Paraformer** | 纯 CPU、轻量 | 基础听写、不想使用显卡 |

不确定选哪个？先用 **Fun-ASR-Nano**；电脑较慢可以换 **SenseVoice-Small**。也可以在「设备检测」页查看 CPU、内存、显卡信息和推荐的配置。

切换模型、量化版本或补充下载文件后，需要重新点击「保存并启动」。模型下载、量化版本（q5_k / q4_k）和硬件建议的细节见[安装与使用详解](docs/安装与使用详解.md)。

**不想下载本地模型？** 在「语音 API」页可以填入 OpenAI 兼容的语音转写服务，例如 `https://api.openai.com/v1`。要注意：录音会发送到该服务，可能需要付费，只有在确认可信的服务上再开启。

## 常用功能

- **改快捷键**：在配置页点击快捷键卡片，按下新的键盘组合或鼠标侧键即可（默认 `CapsLock`）。
- **热词与替换**：在「热词与替换」页用表格添加要纠正的词，也可以用正则规则做精确替换，无需编写代码。
- **LLM 角色**：在识别结果开头说出角色名（例如「翻译」）即可调用对应角色，结果可直接上屏或在弹窗中显示。详见[角色功能如何使用](docs/角色功能如何使用.md)。
- **文件转录**：SAI 在托盘运行时，把音视频文件拖到 `SAI.exe` 上，结果会保存在原文件旁边。详见[文件转录功能如何使用](docs/文件转录功能如何使用.md)。
- **语音短语（测试中）**：录下一段语音和对应文字，以后说这句话就能直接输入指定内容。
- **日记与录音**：按日期保存每一句识别结果和原始录音，可以在界面里打开对应目录。
- **自动更新**：启动时检查 GitHub Releases；Windows 安装版可直接下载安装，也可在设置里关闭检查或跳过某个版本。

## 更多文档

- [安装与使用详解](docs/安装与使用详解.md)：安装向导、模型选择、语音 API、首次启动和详细用法
- [热词功能如何使用](docs/热词功能如何使用.md)：热词、别名、正则替换和自定义短语
- [角色功能如何使用](docs/角色功能如何使用.md)：配置 LLM 角色、输出模式和创建新角色
- [识别语言如何配置](docs/识别语言如何配置.md)：各模型支持的语言和设置方法
- [显卡加速的若干问题](docs/显卡加速的若干问题.md)：Vulkan、DirectML 和显卡相关问题
- [环境依赖安装说明](docs/环境依赖安装说明.md)：FFmpeg、VC++ 运行库等
- [与上游的差异](docs/与上游的差异.md)：SAI 相对 CapsWriter-Offline 做了哪些改动
- [从源码运行与构建](docs/从源码运行与构建.md)：开发环境、源码运行、模型下载和打包步骤

更多内容请浏览 [`docs/`](docs/) 目录。

## 从源码运行

适合想修改代码或自己打包的开发者。普通用户直接下载安装包即可。

```powershell
git clone https://github.com/cskkxjk/SAI.git
cd SAI
uv sync --locked --group build
cd desktop
npm install
npm start
```

源码运行需要 Python 3.14、Git、uv 和 Node.js 24。macOS 目前使用旧版 Tk 窗口，可在仓库根目录运行 `python gui_launcher.py`。完整的模型下载、运行库准备和 Windows 安装包构建步骤见[从源码运行与构建](docs/从源码运行与构建.md)。

## 致谢

SAI 派生自 [**CapsWriter-Offline**](https://github.com/HaujetZhao/CapsWriter-Offline)，原作者为 [Haujet Zhao](https://github.com/HaujetZhao)。离线识别、音素热词、文本合并、LLM 角色等核心能力来自上游；本分支在其基础上重做了桌面体验并更名为 SAI。原项目的名称、图标与版权归上游所有，版权声明保留在 [LICENSE](LICENSE) 中，改动记录见[与上游的差异](docs/与上游的差异.md)。

也感谢 [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx)、[FunASR](https://github.com/alibaba-damo-academy/FunASR)，以及界面设计参考的 [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev)。Codex 与 opencode 为本分支的桌面界面重做、安装包构建和 Windows 适配提供了大量帮助。

如果这个项目对你有帮助，欢迎在[本仓库](https://github.com/cskkxjk/SAI)点个 Star，也请多多支持[上游项目](https://github.com/HaujetZhao/CapsWriter-Offline)。
