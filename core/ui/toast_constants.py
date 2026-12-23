"""
Toast 常量定义模块

集中管理所有 Toast 窗口相关的常量。
"""
import sys
import tkinter as tk

# ============================================================
# 字体和样式常量
# ============================================================

IS_MACOS = sys.platform == "darwin"

# macOS 的 Tk 把正数字号直接当作 NSFont 点数渲染，不按屏幕 DPI 换算，
# 且 tk scaling 对点数字号无效，因此需要手动放大字号才能与 Windows 观感一致。
MAC_FONT_SCALE = 1.4

DEFAULT_FONT_FAMILY = 'PingFang SC' if IS_MACOS else 'Microsoft YaHei UI'


def ui_font_size(size: int) -> int:
    """按平台换算字体点值：macOS 放大固定倍数，其余平台原样返回。"""
    if IS_MACOS:
        return max(1, int(round(size * MAC_FONT_SCALE)))
    return size


# Tk 的正数字号以 point 为单位，会随显示缩放（tk scaling）自动变大；
# 边距、按钮宽高、侧栏宽度等像素尺寸也需要按同一倍率放大。
BASE_TK_SCALING = 96.0 / 72.0


def ui_scale(widget=None) -> float:
    """返回相对 100% 显示缩放的界面倍率（只放大，不缩小）。"""
    if IS_MACOS:
        # macOS 的 Tk 不按 DPI 放大字号，字号已由 ui_font_size 放大。
        return MAC_FONT_SCALE
    try:
        root = widget.winfo_toplevel() if widget is not None else tk._default_root
        if root is None:
            return 1.0
        scaling = float(root.tk.call("tk", "scaling"))
    except Exception:
        # 单元测试里的未初始化 Tk 对象没有 Tcl 解释器，按 100% 处理。
        return 1.0
    return max(1.0, scaling / BASE_TK_SCALING)


def ui_px(value, widget=None):
    """把按 100% 缩放设计的像素值换算到当前显示缩放。"""
    try:
        return max(1, int(round(float(value) * ui_scale(widget))))
    except (TypeError, ValueError):
        return value


DEFAULT_PADDING_X = 20
DEFAULT_PADDING_Y = 15

# ============================================================
# 窗口尺寸常量
# ============================================================

MIN_WINDOW_HEIGHT = 60  # 最小窗口高度

# Text 组件专用
STREAMING_TEXT_HEIGHT = 5  # 流式模式预设行数，避免初始窗口过大
NON_STREAMING_TEXT_HEIGHT = 1  # 非流式模式初始行数
HEIGHT_PADDING = 40  # Text 窗口高度的额外边距
TEXT_WRAP_MODE = tk.CHAR  # Text 组件的换行模式（CHAR=按字符换行，WORD=按单词换行）

# Label 组件专用
LABEL_HEIGHT_PADDING = 30  # Label 窗口高度的额外边距

# Markdown 渲染专用
MARKDOWN_MIN_HEIGHT = 50  # Markdown 窗口最小高度

# ============================================================
# 交互行为常量
# ============================================================

SCROLL_STEP = 60  # 滚轮每次滚动的像素距离
DESTROY_DELAY_MS = 100  # 拖动时延迟销毁的时间（毫秒）

# ============================================================
# 默认配置常量
# ============================================================

DEFAULT_DURATION_MS = 2000  # 默认显示时长
DEFAULT_INITIAL_WIDTH = 0.5  # 默认宽度（屏幕的50%）

# ============================================================
# 内部使用常量
# ============================================================

QUEUE_POLL_INTERVAL_MS = 100  # 队列轮询间隔（毫秒）
STREAM_CHAR_DELAY_S = 0.0001  # 流式输出每个字符的延迟（秒）
TK_SCALING_FACTOR = 2  # Tkinter DPI 缩放因子（仅 Windows 生效，macOS 对点数字号无效）
