# Atlos 分层图

在 `talos` 执行 `pnpm dev:layers`，本地入口为 `http://127.0.0.1:5177/`。区域选择器包含武陵 12 区、四号谷地 6 区及蚀像寻遗（Weekraid），默认进入旧水坝。总桩办公室和首墩内部各有独立场景，可以从相应的地图入口往返。

## 视图与交互

- Region Switch 按需加载一份目标场景数据。地图入口保留游戏配置中的 X/Z 和方向角，以附近地面补全 3D 显示高度。切区时镜头朝目的地的反向入口略微偏移，保留目标区域的完整总览。
- 主站楼层菜单沿用 `L6` 至 `B4`（根据当前区域可用楼层筛选）。点击模型或楼层按钮可聚焦同编号楼层，点击地名则聚焦到具体位置。点击图层图标退出选层并恢复默认轴测总览。
- 地名和点位沿用主站样式、分类和详情。点位使用原始世界坐标，随着相机深度淡化。聚合模式把同类、同层并且屏幕上相邻的点位合并，点击聚合图标可放大查看。
- 海拔使用各场景实际数据范围，色带由紫经蓝连续过渡到金。右下角图例显示同一色带及跨层设施。正视方向与主站一致，Unity X 向右，Z 向上。

## 数据和入口来源

`pnpm --filter @atlos/layers data` 使用 `LAYERS_SOURCE_DATA`、`LAYERS_EXPORTS` 和 `LAYERS_POINT_RELEASE` 指定的输入。分别对应解包游戏数据、导航网格与设施导出，以及点位发布目录。区域清单和二进制网格写入 Git 忽略的 `public/regions`。

四号谷地与武陵大地图分别使用 `map01-ground-all.json` 和 `map02-ground-all.json`。独立场景使用各自的导航网格导出，例如蚀像寻遗使用 `dung01_wrdg001-navmesh.json`，由 noclip 的 `navmesh` 命令读取本机游戏数据生成。在本机使用的是同一 build GUID、不同内容哈希的导航网格快照。每份区域清单记录自己的几何来源，点位和地图配置使用 1.7.2。大地图的设施来自同构建的现有导出。

游戏客户端地图逻辑将 `SwitchButton` 交给 `InitSwitchButton(targetLevelId, directionAngle)`，以配置位置定位，并按楼层决定可见性；`SwitchMask` 负责邻区轮廓贴图及其点击区域，切区时区分连续大地图与独立场景。Atlos 使用 `SwitchButton` 作为可点击入口，箭头方向由配置决定，图标采用 DOM 和 CSS 绘制的 48 × 24 三段灰阶箭头，四角点标签布局参照 [SKPORT 地图](https://game.skport.com/map/endfield) 的 Switch Button。地名使用 Harmony Sans，日间浅底深字、夜间深底白字，底条带轻量阴影和磨砂效果。遂明的地图配置中没有 `SwitchButton` 连接，由 Region Switch 进入。
