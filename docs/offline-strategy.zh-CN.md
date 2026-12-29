# Atlos 离线策略

## 当前决定

本轮不启用生产 Service Worker。`public/manifest.json` 继续提供安装元数据，不能被解释为应用承诺离线启动。

当前页面可以受益于浏览器自己的 HTTP 缓存和局部字体缓存。地图 API、用户同步、点位资源、地图瓦片以及 3D 资源仍按在线功能处理。

## 暂不启用 Service Worker 的原因

- CN 和 ORG 使用不同的资源前缀和发布路径，需要先建立按站点隔离的缓存版本协议。
- HTML 入口和 API 数据具有更新性，错误缓存会让用户停留在旧壳或旧数据。
- 地图瓦片和 3D 资源体积大，不适合随首屏安装缓存。
- 当前没有统一的缓存清理、回滚和失效观测流程。
- Service Worker 失效时的恢复行为需要真实 Android WebView、iOS WebKit 和国产封装浏览器验收。

## 未来启用前的必要条件

1. 为每个 CN/ORG 站点定义带版本号的缓存名称和清理规则。
2. 只缓存同源、带内容哈希的静态 shell 资源，不缓存 API、用户数据、地图瓦片和 3D 资源。
3. HTML 采用网络优先，失败时才使用已验证的旧 shell。
4. 发布、回滚和 Service Worker 更新失败都能清理旧缓存并恢复在线启动。
5. 提供明确的离线状态和重试路径，不把离线数据误认为服务器最新数据。

## 验收命令和场景

```sh
cd talos
pnpm exec playwright test --config playwright.config.mjs test-support/browser/offline-policy.spec.mjs
```

验收至少包含以下情况。

| 场景 | 通过条件 |
|---|---|
| 首次在线启动 | 页面正常加载，未注册生产 Service Worker |
| 断网重新加载 | 当前版本不承诺离线启动，页面不得显示伪造的最新数据 |
| 发布后重新访问 | 不残留旧版本 Service Worker 或旧缓存名称 |
| CN/ORG 切换 | 资源前缀和缓存命名不会交叉污染 |
| 清除站点数据 | 清除后可以重新在线启动，不依赖旧缓存 |

在满足必要条件并完成真实设备验收前，不添加生产 Service Worker 注册代码。
