# Atlos 浏览器兼容性测试矩阵

这份矩阵用于发布前验收，能力判断以实际内核、WebView 版本、GPU 策略和安全上下文为准。国产封装浏览器按内核版本记录，不按品牌名称推断支持情况。

## 自动化矩阵

仓库现有 Playwright 配置已经覆盖以下项目。

| 项目 | 覆盖环境 | 重点 |
|---|---|---|
| `chromium-desktop` | Chromium 桌面，1440×1000 | 主站、CSS 回退、Popover、Storage |
| `firefox-desktop` | Firefox 桌面，1440×1000 | `:has()`、Container Queries、Popover、字体显示 |
| `webkit-desktop` | WebKit 桌面，1440×1000 | Safari 风格 CSS、Popover、视口高度 |
| `chromium-mobile` | Chromium 移动尺寸，390×844 | 触控、`dvh/svh`、移动浮层 |
| `webkit-mobile` | WebKit 移动尺寸，390×844 | iOS 风格视口、字体和触控 |

运行全部行为测试。

```sh
cd talos
pnpm test:behavior
```

运行单个浏览器项目。

```sh
pnpm exec playwright test --config playwright.config.mjs --project=firefox-desktop
pnpm exec playwright test --config playwright.config.mjs --project=webkit-mobile
```

## 能力缺失模拟

在测试上下文中通过 `context.addInitScript` 模拟能力缺失，禁止用 User-Agent 分支代替能力检测。

| 场景 | 模拟方式 | 预期 |
|---|---|---|
| Popover 缺失 | 删除 `HTMLElement.prototype.showPopover` 和 `hidePopover` | Tooltip、FloatingActionBar 仍可定位、关闭和响应键盘 |
| CompressionStream 缺失 | 将 `globalThis.CompressionStream` 和 `DecompressionStream` 设为 `undefined` | 导出普通 JSON，普通 JSON 可再次导入；已有 gzip 导入继续返回可识别错误 |
| Clipboard 缺失 | 删除 `navigator.clipboard` | 保持现有复制失败文案，不加载 polyfill |
| CSS 视觉能力缺失 | 使用 Firefox/WebKit 项目和截图对比 | 退化为静态背景、普通圆角和无磨砂效果，内容仍可读 |
| 离线启动 | 拦截网络后重新加载 | 本轮不承诺离线启动，页面不应注册生产 Service Worker |

## 真实设备验收

自动化浏览器不能替代以下发布前验收。每次记录浏览器版本、系统版本、WebView 版本、GPU/硬件加速状态和安全上下文。

| 类别 | 最低验收集合 | 重点 |
|---|---|---|
| Android | Chrome、Android System WebView | WebGL2、Popover、压缩 API、视口高度 |
| iOS | Safari、微信内置页 | WebKit 视口、字体加载、Popover、剪贴板权限 |
| 国产封装 | 360、QQ、微信、搜狗、百度、夸克、UC 至少各一台 | 实际 Chromium/WebView 版本、GPU 策略、Cookie 和安全上下文 |
| 桌面 | Chrome、Edge、Firefox、Safari | CSS 回退、存储、字体和网络失败 |

以下场景属于 3D 冻结范围，本轮只记录结果，不修改实现。

- Layers 无 WebGL2
- World 无 WebGPU
- GPU context lost
- Noclip Viewer 和桥接初始化失败

## 发布前通过标准

1. Chromium、Firefox、WebKit 自动化项目通过。
2. Popover 和压缩 API 缺失模拟通过。
3. CSS 回退截图中没有不可读文本、不可点击控件或布局溢出。
4. 国产封装浏览器记录实际内核版本和失败能力，不以品牌结论替代测试。
5. 3D 冻结范围的测试只产生记录，不要求本轮改变用户界面。
