# ORG Beta 全资产验收

适用于 `uat/test-environment-20261219`。本轮对照基线为 Atlos `768ae1bb` 和私有 Atlos-assets `db4a7bc6`。保留分支中的快捷登录、进度同步测试和 Beta 认证配置。之前由缺图环境生成的两张覆盖表已经恢复，勿再应用 `12bb711b` 和 `dfbb123f`。

## 1. 同步工作区

在 Atlos 根目录确认分支和本地改动，使用 `git pull --ff-only` 更新。若有未提交工作或分支分叉，先保留本地修改并核对差异。使用 Node 26、pnpm 10.5 和 Git LFS。

在 `Atlos/talos` 执行 `pnpm bootstrap --frozen-lockfile`。保留已有的本地配置。首次设置时按 [README](README.md) 复制两份模板。要和本轮预检对照，确认本地 `config/config.r2.json` 的 `web.build.cdn` 为 `https://cdn.opendfieldmap.org`，`web.build.deployChannels.beta.r2Prefix` 为 `/_beta/endfield/atlos`。离线检查无需部署密钥。

将[私库 Atlos-assets](https://github.com/Terra-Online/Atlos-assets) 与 Atlos 放在同一级。在私库中执行以下命令。若没有访问权限，报告缺少的仓库权限，不要用缩减的资产覆盖主线数据。

```sh
git fetch origin main
git switch --detach db4a7bc6
git lfs pull --include="runtime/**,assets/images/item/**,assets/images/marker/**,assets/images/emoji/**" --exclude=""
pnpm install --frozen-lockfile
pnpm assets install --dry-run --prune
```

首次安装执行 `pnpm assets install`。已有旧资产时，先确认预览中的覆盖和删除范围，保留需要的本地修改，再执行 `pnpm assets install --replace --prune`。不要执行反向的 `refresh`。更新时需清掉旧版四号谷地单模式瓦片，保留新的昼夜目录。

私库已提供分层数据、白模和字体。无需配置 `apps/layers/data/sources.json` 或运行 Layers 数据提取命令。若报覆盖表不一致，核对私库版本、LFS 下载和旧瓦片。不要用 `pnpm data tile-coverage` 改写验收基线。

## 2. 本地构建和预检

在 `Atlos/talos` 执行以下命令。

```sh
pnpm build --target org --channel beta --dist-dir dist/uat
pnpm preflight --target org --channel beta --dist-dir dist/uat
git diff --exit-code HEAD -- src/data/map/tileCoverage.json src/data/map/satelliteCoverage.json
node --test --test-name-pattern="ORG Beta|offline preflight" scripts/tasks.spec.mjs
pnpm exec vitest run src/services/http/authRuntime.spec.ts src/services/progress/syncClient.spec.ts src/component/shared/sync/ProgressSyncHost.spec.ts src/services/markerDataTransfer.spec.ts src/store/history.spec.ts
```

检查 `dist/uat/.atlos-build.json` 的 `org/beta`、`sourceOnly: false`、四个应用和 Beta CDN 前缀。对照本轮资产，分层清单目录为 `layer/regions/170257f52d107aac`，白模目录为 `layer/dial/2c01b3d0c00f4fa4`。确认主站和用户中心的认证请求都指向 `https://oem-backend-uatenv.cirisus.workers.dev`。预检只校验本地文件和配置，不能证明远端登录成功。

## 3. 在 Beta 切换后端

只有 `https://beta.opendfieldmap.org` 提供切换。默认使用 UAT；确认切换后当前标签页刷新，站内跳转和刷新保留选择。环境标识会一直显示。标签页之间不会同步切换。无法写入会话存储时保留原环境。两种环境的本地进度和缓存分开，切换不会迁移数据。

PROD 兼容模式只允许匿名查看点位公开评论、公开图片和全局收集统计。登录、个人资料、绑定、实时连接、同步、上传和互动不可用。浏览器只向 Beta 同源 `/beta-api/` 发起这些查询；Cloudflare Access 登录只用于访问 Beta，不会作为生产账号登录。无法读取时不会回退到直连生产 API。返回 UAT 再做已授权的账号联调。

发布 Beta 时保留 `talos/functions/` 和打包生成的 `_routes.json`，通过完整 ORG Beta 发布流程一起更新资源和 Pages。确认 `oem-root-uatenv` 的 `beta` 分支和 Beta 域名的 Access 策略覆盖 `/beta-api/*`。不要单独上传静态目录，不要修改正式站点或后端。

## 4. 下一步联调

在已授权的 UAT 环境使用测试账号。开发快捷登录仅在 `pnpm dev` 下可见，默认请求本机 8787 端口。Beta 的 UAT 模式走正常登录。先检查请求目标，再进行账号写入测试。

- 两个独立会话登录同一测试账号。标记、撤销、重做后刷新另一端核对进度，确认无变化时不重复写入。
- 验证离线重试和双端修改冲突。退出并切换账号后，旧请求不得把进度写入新会话。导入记录后核对撤销历史已清空。
- 回报两边的提交、预检结果、失败步骤及脱敏后的请求目标和状态码。没有可用后端或账号时将联调列为待验证。不要把凭证和私有资产提交到 Atlos。

构建和预检不代表获得发布、部署或切换流量的授权。
