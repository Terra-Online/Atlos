# Atlos 前端浏览器兼容性与改造计划

审查日期为 2026-12-20。版本号表示浏览器通常具备该能力的最低版本，实际结果仍受 GPU 驱动、企业策略、WebView 配置和安全上下文影响。

## 一、条件支持特性大表

| 能力 | Atlos 用途 | Chrome / Edge / Chromium | Firefox | Safari macOS / iOS | Android WebView 与国内封装浏览器 | 当前影响 |
|---|---|---:|---:|---:|---|---|
| ES Modules | 主站 type=module 入口 | Chrome 61+，Edge 16+ | Firefox 60+ | Safari 10.1+，iOS 10.3+ | 取决于实际内核，兼容模式可能失败 | 旧浏览器可能在应用代码执行前白屏 |
| 动态 import | Layers、Intel 和按需加载 | Chrome 63+ | Firefox 67+ | Safari 11.1+ | 取决于 WebView 内核 | 旧内核无法加载部分功能 |
| Pointer Events | 地图拖动、触屏和 Three 控制器 | Chrome 55+ | Firefox 59+ | Safari 13+ | 现代 WebView 通常支持 | 移动交互依赖该能力 |
| Canvas 2D | 主地图标记回退、行为线和热图 | 长期支持 | 长期支持 | 长期支持 | 通常支持 | 主地图基础降级路径 |
| WebGL2 | 主地图加速标记、Layers 全部 3D | Chrome 56+，Android Chrome 58+ | Firefox 51+ | Safari 15+，iOS 15+ | 依赖 WebView 版本和 GPU 策略 | Layers 是硬依赖，主地图是性能增强 |
| WebGPU | World 主渲染器和路线叠加 | Chrome / Edge 113+ 桌面，Android Chrome 121+ | Firefox 141+ 部分支持，Linux 当前不可用，Android Firefox 不可用 | Safari 26+，iOS Safari 同步跟随 | 必须验证实际 navigator.gpu 和 Adapter | World 优先使用 WebGPU，启动时可回退到符合要求的 WebGL2 |
| ResizeObserver | 地图、侧栏、弹层和画布尺寸同步 | Chrome 64+ | Firefox 69+ | Safari 13.1+ | 旧 WebView 可能缺失 | 多个组件已有 window resize 回退 |
| IntersectionObserver | 懒加载、分页和可见性判断 | Chrome 51+ | Firefox 55+ | Safari 12.1+ | 旧 WebView 可能缺失 | 缺失时部分懒加载逻辑直接跳过 |
| Popover API | ActionBar、Tooltip 和部分浮层 | Chrome 114+ | Firefox 125+ | Safari 17+ | 取决于内核 | Context Menu 有回退，其他浮层不完整 |
| BroadcastChannel | 多标签进度同步 | Chrome 54+ | Firefox 38+ | Safari 15.4+ | 旧 WebView 可能缺失 | 已回退到 storage 事件 |
| Clipboard API | 复制分享链接 | Chrome 66+ | Firefox 63+ | Safari 13.1+ | 权限和安全上下文限制明显 | 目前只有失败提示 |
| CompressionStream / DecompressionStream | OEM 记录和 Intel 导入 | Chrome 80+ | Firefox 113+ | Safari 16.4+ | 旧内核可能运行时抛错 | OEM 记录没有统一能力检测 |
| Document Picture-in-Picture | 地图独立小窗 | Chrome 116+，Edge 同步 | Firefox 151+ | Safari 不支持 | Android 和 iOS 不支持 | 已检测并本地化禁用 |
| WebSocket | 通知实时推送和位置同步 | 现代版本均支持 | 现代版本均支持 | 现代版本均支持 | 代理或内置网络层可能阻断 wss | 有重连机制 |
| localStorage / sessionStorage | 视图、进度、主题和窗口握手 | 长期支持 | 长期支持 | 长期支持 | 隐私模式和第三方隔离会影响 | 部分模块捕获错误，部分直接读取 |
| crypto.subtle | 进度校验和哈希 | 现代安全上下文 | 现代安全上下文 | 现代安全上下文 | HTTP 或自定义内置页可能不是安全上下文 | 没有统一能力提示 |

### CSS 条件支持

| CSS 能力 | 主要位置 | Chrome / Edge | Firefox | Safari | 不支持时的表现 |
|---|---|---:|---:|---:|---|
| :has() | 标记、输入框、分段控件和侧栏状态 | 105+ | 121+ | 15.4+ | 状态选择器整条失效 |
| Container Queries | 侧栏和过滤器布局 | 105+ | 110+ | 16+ | 窄屏布局可能不堆叠 |
| @property | 滚动渐变和卡片动画 | 85+ | 128+ | 16.4+ | 自定义属性仍可用，动画变为非插值 |
| color-mix() | Layers 图例和详情颜色 | 111+ | 113+ | 16.2+ | 部分颜色声明被丢弃 |
| dvh / svh | 移动视口和弹层高度 | 108+ | 101+ | 15.4+ | 地址栏变化时高度可能跳动 |
| backdrop-filter | 面板、弹层和图例 | 76+ | 103+ | 18+，旧版本多用 -webkit- | 磨砂消失，透明面板可读性下降 |
| mask-image | 图标和边缘渐变 | 无前缀约 120+，旧 Chromium 多用 -webkit- | 53+ | 15.4+ 无前缀 | 图标遮罩或边缘渐变消失 |
| corner-shape | 圆角增强效果 | 依实现而异 | 依实现而异 | 依实现而异 | 仅损失视觉增强 |

## 二、改造原则

1. 主地图保持现有启动路径，不在所有用户启动时执行 WebGPU 或 WebGL 预检。
2. Layers 和 World 只在用户进入对应功能时处理能力问题。
3. 新版浏览器继续走现有原生 API，不加载全局 polyfill。
4. 回退代码放在对应功能 chunk，避免主站入口增加常驻脚本和请求。
5. 使用能力检测和错误码，不通过 User-Agent 猜测浏览器。
6. 视觉增强优先采用静态 CSS 回退，避免 JavaScript 模拟层。
7. 西文界面沿用各组件原有的大小写设置和 Novecento 字体，不统一套用小型大写。

## 三、按优先级执行的改造计划

| 优先级 | 具体修改 | 目标文件 | 测试方案 | 新版流量影响 |
|---|---|---|---|---|
| P0 | 保持 3D 渲染算法、World 双后端和桥接冻结，只允许 Layers 初始化失败显示现有错误状态并重试 | `talos/apps/layers/src/scene/`、`talos/apps/world/`、`talos/packages/world-viewer/`、`talos/packages/world-format/` | 通过路径审查和 diff 检查确认渲染核心与 bridge 无改动 | 新版 3D 成功路径零额外请求，失败路径增加局部 Retry |
| P0 | 将 `.local/**` 加入 ESLint 显式忽略，保持生成物不参与规则检查 | talos/eslint.config.js | 直接运行 `pnpm exec eslint . --max-warnings=0`，并运行仓库 `pnpm lint` | 仅减少无关扫描，不影响产物 |
| P0 | 更新 Browserslist 使用的 `caniuse-lite` 数据，消除开发启动时的过期数据提示 | talos/package.json、talos/pnpm-lock.yaml | `pnpm install --frozen-lockfile` 后运行 `pnpm exec browserslist` 和 Vite 构建 | 仅更新开发构建数据，不增加运行时请求 |
| P1 | CompressionStream 缺失时导出普通 JSON，导入同时接受 JSON 和现有 gzip | `src/platform/storage/record.ts`、`src/platform/storage/browser.ts`、相关调用方 | 模拟 CompressionStream/DecompressionStream 缺失，验证 JSON 文件名、JSON 导入和现有 gzip 路径 | 现代浏览器继续使用现有 gzip，旧浏览器不丢失导出能力 |
| P1 | Clipboard 保持现有复制流程和失败文案，本轮不新增分享 API 或改写提示 | `src/platform/clipboard.ts` 及分享调用方 | 权限拒绝、非安全上下文和 API 缺失保持现有测试覆盖 | 成功路径和新版流量均不变 |
| P1 | 保留 ContextMenu 现有 fallback，只给 PopoverTooltip 和 FloatingActionBar 增加局部 overlay fallback | `component/actionBar/ActionBar.tsx`、`component/popover/popover.tsx` | 移除 `showPopover` 能力后验证悬停、聚焦、点击和关闭 | 现代浏览器继续使用原生 Top Layer |
| P1 | CN 和 ORG 都保留现有 Google Fonts 预加载策略 | `index.html`、各应用 Vite HTML 注入配置 | CN 和 ORG 构建都确认保留 `fonts.googleapis` 预加载 | 保持现有字体请求和视觉策略 |
| P1 | 主站、Intel、User Hub 和 Layers 设置显式 Vite `build.target`，不引入 legacy bundle | `vite.config.js`、各应用 Vite 配置 | 产物语法检查和支持范围内的 Playwright | 不发送第二份 legacy bundle |
| P1 | 按当前主入口和 Layers chunk 的实测体积调整 Vite 警告阈值，不改变拆包图 | `talos/vite.config.js`、`apps/layers/vite.config.ts` | 主站和 Layers 构建不再出现 chunk size 提示，产物文件和请求数保持一致 | 只改变构建提示阈值，不影响用户流量 |
| P2 | 为主站高影响 CSS 增加静态回退 | `src/styles/mapSurface.scss`、Viewer、Region Switch、Notify、Scale、Filter List 和 PiP SCSS | CSS feature flag、截图对比、旧 Firefox 和 Safari 视觉测试 | 只增加少量 CSS |
| P2 | 扩展跨浏览器、WebView 和 GPU 测试矩阵 | `playwright.config.mjs`、`test-support/browser/offline-policy.spec.mjs`、Clipboard 测试和测试矩阵文档 | 自动化覆盖 Chromium、Firefox、WebKit，发布前做真实 Android WebView、iOS WebKit 和国产封装浏览器验收 | 不增加生产 polyfill |
| P2 | 明确离线策略并增加验收测试 | `docs/offline-strategy.zh-CN.md`、`test-support/browser/offline-policy.spec.mjs` | 验证 Manifest 存在且生产环境不注册 Service Worker，未来启用前再做缓存清理和版本切换 | 本轮不引入 Service Worker，避免缓存发布风险 |

## 四、实施阶段

| 阶段 | 范围 | 完成标准 |
|---|---|---|
| 第一阶段 | P0/P1 | 完成 lint 规则边界和非 3D API 回退设计，3D 预览及桥接保持不变。主地图首屏请求和帧循环不增加常驻兼容层 |
| 第二阶段 | P1 | 完成经确认的记录、复制链接、Popover 和 CN 字体改造，现代浏览器保持原生路径 |
| 第三阶段 | P2 | 已完成主站静态 CSS 回退、自动化测试矩阵和离线策略决策；真实设备验收仍需发布前执行 |

## 五、验收标准

| 验收项 | 通过条件 |
|---|---|
| 主地图新版性能 | Chrome、Edge、Safari、Firefox 的首屏请求和帧循环不因兼容改造增加常驻脚本 |
| 主地图无 WebGL2 | 瓦片、点位、点击和聚合仍可用，渲染器显示 Canvas 2D |
| Layers 无 WebGL2 | 初始化失败显示现有错误状态并提供 Retry，仍没有伪造 2D 3D 视图 |
| World 无 WebGPU | 按 [GPU 启动与恢复说明](../talos/apps/world/docs/gpu-recovery.md) 验证 WebGL2 回退及能力不足时的错误提示 |
| GPU context lost | 本轮不改 3D 恢复逻辑，待 3D 优化完成后单独验收 |
| 剪贴板失败 | 保持现有失败文案和复制流程，本轮不新增手动复制或分享 UI |
| 旧压缩 API | 可以导出普通 JSON，普通 JSON 可以再次导入，现代浏览器继续导入导出现有 gzip 格式 |
| Popover 缺失 | Context Menu、ActionBar 和 Tooltip 都可以操作 |
| CN 字体请求 | CN 构建不依赖 Google Fonts 才能完成首屏显示 |
| 构建体积 | 不引入全局 legacy bundle，不向所有用户发送兼容 polyfill |

## 参考资料

- [跨浏览器测试矩阵](./browser-compatibility-test-matrix.zh-CN.md)
- [离线策略](./offline-strategy.zh-CN.md)
- [MDN GPU](https://developer.mozilla.org/en-US/docs/Web/API/GPU)
- [MDN WebGL2RenderingContext](https://developer.mozilla.org/en-US/docs/Web/API/WebGL2RenderingContext)
- [MDN DocumentPictureInPicture](https://developer.mozilla.org/en-US/docs/Web/API/DocumentPictureInPicture)
- [MDN CompressionStream](https://developer.mozilla.org/en-US/docs/Web/API/CompressionStream)
- [Vite build.target](https://vite.dev/config/build-options#build-target)
