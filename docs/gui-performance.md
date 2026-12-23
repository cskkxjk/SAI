# GUI 缩放性能对照笔记

排查 SAI 窗口拖边框卡顿时，先读了本机已安装的两个 Electron 应用源码。

## DeepSeek Harness

- `@deepseek-ai/dsh-client-ui-layout` 的 `AppFrame.tsx` 用 `ResizeObserver` 观察框架自身
  （不是整个 window）。回调用 `raf ??= requestAnimationFrame(...)` 合并，一帧只测量一次。
- 同一份 `AppFrame.tsx` 的 `DragHandle` 用 pointer capture 记录拖动起点；pointermove 也只把
  最新位置放进一个 rAF，不会在每个事件上排版。
- 列宽由 CSS Grid 的 `minmax()` 在浏览器同一次布局中求解，JS 只保存离散状态（折叠、轨道、
  拖动基准）。源码注释专门说：如果 JS 自己逐帧算挤压，CSS 和 JS 会差一两帧，产生可见抖动。
- 拖动期间设置 `data-dragging` 并关闭 CSS transition，松手后才恢复动画。
- 组件按选择器订阅状态，父子 slot 用 `useMemo` 隔开；高开销的列表/面板不因父级重绘全部重算。

## Paseo

- 桌面主进程（`dist/main.js`）只把 `browser-window` 的 `resize` 事件转成
  `paseo:window:resized` IPC（`dist/window/window-manager.js` 的 `setupWindowResizeEvents`）。
- 前端是 Expo/React Native Web（打包清单中的 `react-native-web@0.21.2`），布局、滚动和绘制都交给
  Chromium 的 CSS 布局/合成器；动画用 `requestAnimationFrame`。
- 也就是说，它的流畅不是靠“Qt/Electron 的按钮更快”，而是靠统一的布局引擎、事件合并和
  GPU 合成。

## 对 SAI 的启发和落地

Tk 每个控件都有自己的 Tk 窗口，`<Configure>` 会向上冒泡式地引发 geometry 传播；Canvas
也不会被浏览器合成器自动缓存。SAI 之前卡顿的直接原因不是“Python 慢”，而是我们在每一个
`<Configure>` 里都对卡片做 PIL 超采样+高斯模糊，并且让四个页面和几十个换行标签一起重排。

现在的对应实现：

- 窗口拖动使用一次 resize 事务：只记最新尺寸，140ms 停稳后才提交一次；拖动期间用当前窗口
  的静态快照占位（非 Windows 退化为纯色提示）。
- 只 `grid` 当前页面；其它页面 `grid_remove`，不参与 Tk 的 geometry 传播。
- `ScrollPage._resize` 与自动换行在普通事件流里用 `after_idle` 合并（对应 DSH 的 rAF 合并）。
- 卡片不再逐次画高斯阴影，改用无阴影圆角描边；大卡片下采样用 BOX，停顿时缓存结果。
- 自绘 `PillButton` / `Switch` / `NavButton` 只在尺寸真的改变时重画。

本机（Windows、2560x1080、100% 缩放、Python 3.14）用连续改变 3px 宽度模拟拖拽的测量：

| 阶段 | 耗时 |
|---|---:|
| 优化前每帧 | 约 850ms |
| 拖动中每帧（稳定后） | 约 12–16ms |
| 首次抓取快照（只发生一次） | 约 90ms |
| 松手后恢复完整界面的全量排版 | 约 300ms |

拖动中不再逐帧重排，所以拖动过程是平滑的；松手后再恢复真实内容。若要做到恢复也一帧完成，
Tk 需要把整棵控件树的重排降到 16ms 内，这超过当前 Tk 工具链的渲染方式；这也是 Electron 用
Chromium/CSS 与 Tk 用 GDI 控件树的本质差异。
