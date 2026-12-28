# Changelog

## [v0.9.3] - 2026-12-28

### Ink & Performance / 笔锋引擎与 120Hz 性能
- **Ink Engine v2 physics calligraphy pipeline**: Velocity-pressure decoupled stroke entry/taper, elliptical nib envelopes built from convex capsule subpaths (`nonzero` fill with artifact-free closed loops), real-handwriting dynamics and fairing, and v2 rendering enabled by default for legacy fountain/gel notes (with Apache-2.0 attribution for Google `ink-stroke-modeler` / `ink` in `THIRD_PARTY_NOTICES.md`).
- **Large-canvas 120Hz performance**: Supersampled bitmap proxy during large-selection transforms (`>200` strokes), incremental tail-append tile rendering, persistent tile pooling with PDF raster memory budgeting, incremental Ink v2 modeling and live-ink prefix baking, hot-path/240Hz nib optimizations, split time-machine snapshot transactions, and faster sync/share-room server hot paths.
- **全新物理笔锋引擎 2.0**：速度-压感解耦的顿笔入锋与收笔出锋、基于严格凸椭圆胶囊子路径的斜切笔头（闭环与急折零黑块/零叠色）、面向真实手写调校的压感与平滑动力学，并默认对历史钢笔/中性笔笔记生效（已在 `THIRD_PARTY_NOTICES.md` 规范致谢 Google `ink-stroke-modeler` / `ink` Apache-2.0 开源项目）。
- **大画布 120Hz 满帧升级**：超过 200 笔的大选区拖动自动切换超采样位图代理、抬笔纯尾部追加保留既有瓦片增量重绘、持久化瓦片池与 PDF 像素预算控制、Ink v2 增量建模与实时笔迹前缀烘焙、消除 240Hz 笔尖重排开销、时光机快照拆离读写事务，并优化后端同步与分享房间热路径。

### Interface, Motion & Pen Ergonomics / 界面质感、动效与笔轮交互
- **Ceramic frosted UI & high-visibility nib**: Refined pure-white ceramic and obsidian frosted surfaces, high-contrast dual-tone precision crosshair cursors, true-width nib preview with subtle locate ripple, unified pencil/fountain width calibration, and centered split-pane drop overlays and divider handles when the sidebar is open.
- **Fixed 3-slot orbital wheel, vector eyedropper & layer recovery**: Separate fixed 3-color quick slots for writing pens and highlighters with in-place replacement, native WebPane avoidance for the collapsed wheel, vector-aware eyedropper sampling true ink colors directly from strokes, and one-click top banner recovery when drawing onto a hidden or locked layer.
- **Workspace init card & bookshelf transitions**: Smooth morphing workspace creation card (with optional description, paper pattern, and drag-and-drop initial files) and in-place bookshelf card-to-canvas expand transitions respecting `prefers-reduced-motion`.
- **纯白陶瓷 / 黑曜石微磨砂界面与笔尖定位**：全线对齐微磨砂陶瓷与黑曜石视觉、高对比双色细十字光标、真实笔宽笔尖预览与瞬态定位涟漪、统一铅笔与钢笔同号粗细校准，并修复侧边栏展开时分屏拖放浮层与分隔线居中对齐。
- **星轨笔轮固定 3 色槽、矢量吸管与图层自愈**：写字笔与荧光笔拆分独立固定 3 快捷色槽（点选永不乱跳、新色原地替换），折叠球自动避让原生网页子窗；吸管优先读取矢量笔迹原始墨水色；遇到隐藏或锁定图层时顶部弹出「显示并解锁」一键恢复条并对异常笔刷参数防呆兜底。
- **新建工作区形变卡与书架展开转场**：新建工作区平滑形变为微磨砂初始化卡（支持简介、纸纹与文件拖入），书架卡片原位展开进入全屏画布，完整适配系统减弱动态偏好。

### Study Media, Drag-Out & Collaboration / 视频学习、长按拖图与多人协作
- **Video autoplay, loading states, shortcuts & Baidu stream stability**: Natural-order cross-folder playlist autoplay with cancelable countdown, staged loading spinner and buffered range bar, keyboard shortcuts (`Space`, arrows, `M`) with transient OSD, progress persistence across retries, and token/stream self-healing for long Baidu Netdisk playback.
- **Long-press lift, WebPane drop & multi-format clipboard**: Long-press inside a selection or at the end of a marquee to lift a floating 60Hz rainbow-halo preview; stylus `PointerEvent` drag drops directly into embedded WebPanes and writes `CF_HDROP` + `PNG` + `CF_DIB` to the OS clipboard when released outside the window (mouse retains native Win32 OLE drag-out); plus Win32 borderless `Alt` menu loop guard and WebView2 pen click fallback.
- **Presentation mode & real avatars**: Cross-screen contain-fit viewport following, host Presentation Mode with live follower status popover and shared in-frame annotation, and real account avatars with initial fallbacks.
- **视频连播、加载态、快捷键与百度网盘流稳定性**：支持按工作区自然顺序跨目录自动连播与倒计时胶囊、三阶段加载环与已缓冲进度条、`Space`/方向键/`M` 快捷键与 OSD 浮标、断连自动续播进度，以及百度网盘长播令牌续签与卡顿无感恢复。
- **手写笔长按抬起直投内置浏览器与多格式剪贴板**：选区内部或框选终点原地长按抬起 60Hz 彩虹光晕悬浮预览窗，手写笔经 `PointerEvent` 流畅跟踪并直投内置网页，拖出窗外松笔自动写入 `CF_HDROP` / `PNG` / `CF_DIB` 多格式剪贴板（鼠标保留 Win32 OLE 原生拖出）；同时根治无边框窗口单按 `Alt` 隐形菜单假死与手写笔偶发点不动按钮问题。
- **多人协作演示模式与真实头像**：升级跨屏自适应视角跟随、新增房主演示模式（锁定视角并允许镜内共写）与实时跟随人数浮层，支持展示真实用户头像。

### Reliability, Sharing, Updater & Governance / 弱网防护、分享修复、静默更新与合规
- **Captive-portal guard & sync/share fixes**: Detects captive-portal HTML hijacks and 502/503/504 maintenance responses without false sign-outs or local data loss, retries 401 blob transfers with fresh auth config, fixes guest chapter switching and `/skeleton` initial focus on public share links, strictly verifies local blob presence before reporting 200 (enabling seamless re-upload promotion), fixes copying/dragging/pasting blob-backed PDF clip cards, freezes native WebPanes behind popovers, and adds layered React error boundaries.
- **Silent updates & open-source governance**: Switches Windows desktop updates to `"installMode": "quiet"` for zero-wizard restarts, adopts `@folven/kit` and `@folven/auth` `v0.1.0` with automated compliance/CSP guards, and adds bilingual `CLA.md`, `TRADEMARKS.md`, and updated `THIRD_PARTY_NOTICES.md`.
- **弱网与校园网门户防护及分享/摘录修复**：识别校园网认证劫持与网关错误页并明确提示笔记安全留在本地（绝不误踢登出），修复 401 令牌过期续签与离线 PDF 回退，修复公开分享访客切章、首屏聚焦、缺失 `local` Blob 诚实 404 自动升迁及 Blob 化 PDF 摘录卡片拷贝/拖出/粘贴丢失，建立原生网页弹窗冻结机制与分级 React 错误边界。
- **无感静默更新与开源治理**：Windows 桌面更新切为 `quiet` 静默安装模式，接入 `@folven/kit` 与 `@folven/auth` `v0.1.0` 及自动化合规/CSP 门禁，新增双语 `CLA.md`、`TRADEMARKS.md` 并更新 `THIRD_PARTY_NOTICES.md`。

## [v0.9.2] - 2026-12-24

Fixed Dexie `PrematureCommitError` (`Transaction committed too early`) when uploading >50–100 queued local strokes/ops, plus batched conflict and snapshot media hydration during workspace sync.

修复离线或连续书写积压超过 50–100 条笔迹/操作后上传触发 Dexie `PrematureCommitError`（事务过早提交）的问题，并改为分批处理冲突与快照媒体水合。

## [v0.9.1] - 2026-12-22

Native WebView2 window drag on Windows (fixes mouse/pen drag lockups) and elimination of the ~20 s periodic UI freeze (sync snapshot caching, cover sync storm, redundant writes).

使用 Windows WebView2 原生窗口拖拽（修复鼠标/笔拖动卡死），并消除约 20 秒一次的周期性界面卡顿（同步快照缓存、封面同步风暴、冗余写入）。

## [v0.9.0] - 2026-12-21

**Folven Canvas Public Beta** — Multimodal study desk (PDFs, lecture videos, web panes, notes, and 120Hz handwriting with spatial anchors), expandable PDF margins, 18 native spatial MCP tools writing strictly into an isolated AI layer, live multi-user collaboration with time-machine replay, standalone Docker self-hosting with built-in auth and `/mcp`, silent desktop updater with `min_server_version` anti-brick gate, and video full-bleed / fullscreen playback.

**素幅 · Folven Canvas 公开测试版** — 多模态学习工作台（PDF、网课视频、网页、笔记与 120Hz 手写空间锚点互联）、PDF 自由扩页、18 项原生空间 MCP 工具（严格写入独立 AI 图层、一键可撤销）、多人实时协作与时光机回放、内置鉴权与 `/mcp` 的一键 Docker 自托管、带 `min_server_version` 防变砖门禁的桌面静默更新器，以及视频铺满与全屏播放。

## [v0.6.0] - 2026-12-15

Introduce Concentric Orbital Arc v4 and Ink Engine 2.0 while decoupling writing from background work.

推出同心轨道弧 v4 与笔迹引擎 2.0，并将书写与后台任务解耦。

## [v0.5.3] - 2026-12-14

Reduce writing and page-turn stutter, correct landscape PDF page detection and refresh account avatars on window focus.

减少书写与翻页卡顿，修正横向 PDF 页码识别，并在窗口聚焦时刷新账户头像。

## [v0.5.2] - 2026-12-14

Refine workspace creation, scoped blob caching, editable PDF clips, reading positions and native web-pane navigation.

优化工作区创建、限定范围的文件缓存、可编辑 PDF 剪辑、阅读位置与原生网页面板导航。

## [v0.5.1] - 2026-12-14

Promote stored blobs without redundant transfer, improve snapshot synchronization and keep the companion scratchpad aligned with the active PDF reader.

支持复用已存储文件、改进快照同步，并让伴随草稿纸跟随当前 PDF 阅读器。

## [v0.5.0] - 2026-12-13

Launch the Liquid Glass spatial canvas with a unified 18-tool MCP catalog, OIDC sign-in, tree-based access control and spatial indexing.

推出 Liquid Glass 空间画布与统一的 18 项 MCP 工具，支持 OIDC 登录、树形访问控制和空间索引。
