# 架构与设计决策

> 面向接手者：系统拓扑、模块职责、关键决策的来龙去脉。业务行为见 `product-guide.md` / `sync-and-data.md`；日常仓库操作见 `AGENTS.md`。

---

## 一、系统拓扑

```
┌────────────────────────────────────────────────┐
│        一套 React 应用（src/pages/newtab）        │
├───────────────────────┬────────────────────────┤
│  Chrome 扩展（WXT）     │   网页版（Vite）          │
│  newtab 覆盖新标签页     │   sync.pathmemos.com    │
└──────────┬────────────┴───────────┬────────────┘
           │   同一账号读写同一份云数据   │
           ▼                        ▼
┌────────────────────────────────────────────────┐
│   Cloudflare Worker（proton-collect-sync）       │
│   静态资产托管 + 同步 API + 代理（favicon/title）  │
│   存储：R2 桶 proton-collect-sync                │
└────────────────────────────────────────────────┘
```

- **一套代码双端发布**：扩展（WXT 构建，manifest 继承 package.json 版本）与网页版（Vite 构建 dist-web）共享 `src/pages/newtab` 全部界面与逻辑
- **平台差异收敛在 `src/platform.js`**：`openUrl`（扩展 `chrome.tabs`：新标签页用 `tabs.create`，当前标签页替换为「同位置新建目标标签页并关闭原标签页」，让目标请求与新标签页一样由浏览器发起、规避部分站点对 `chrome-extension://` 跨域来源的拒绝；网页用 `window.open` / 页内跳转）、`getBrowserBookmarks`（仅扩展，读 chrome.bookmarks）、`getHistory`（仅扩展，读 chrome.history，仅本机）
- 账号与数据互通：主数据手动上传/从云端恢复后两端可见；备忘录文本自动同步；扩展与网页版共用同一套 React 代码

## 二、模块职责

> **本节是全仓唯一的逐文件结构清单**；README 与 AGENTS 只保留目录级摘要。模块增删只改这里。

```
src/pages/newtab/
  App.jsx                 页面组装：诗词区 → 搜索 → 看板 → 设置 → 撤销 toast（含渲染异常 ErrorBoundary、同步状态徽标、主题/底色与背景图片缓存）
  grid.js                 列数常量与自适应函数（<640 单列）
  components/
    BookmarkBoard.jsx     看板编排：列容器、自研指针拖拽（卡片排序 + 磁贴跨分组）、FAB、弹窗调度
    BookmarkSearch.jsx    搜索（拼音索引按需加载 pinyin-pro；组件本身也按需懒加载）
    SettingsPanel.jsx     设置入口（齿轮按钮常驻主包；点开才懒加载弹窗主体）
    SettingsModal.jsx     设置弹窗主体（外观 / 云同步 / 导入与备份 / 词库管理 四 tab；懒加载 chunk）
    PoemLibManager.jsx    词库管理面板（分类切换 + 表格增删改 + 搜索分页；内置删=隐藏可恢复、改=覆盖）
    board/
      layoutEngine.js     布局纯函数：v2 列式归一、v1→v2 迁移、槽位↔显示列换算
      widgets.jsx         卡片部件（memo 化）：分组卡（子分组标签并入标题行并可直接拖拽排序、已保存图标圆角展示）/ iframe 卡（⋯ 菜单、懒挂载、离屏卸载、标题栏悬停浮现、可逐卡保持加载）/ 待办清单卡（无标题、未做/已做页签、操作悬停浮现、悬停 + 弹窗新增、卡片底色预设、行内编辑、卡内把手拖拽）/ 浏览历史卡（仅扩展版，本机 chrome.history 实时查询）/ 备忘录卡（无标题、输入区无边框、支持 Markdown 编辑/预览与快捷键、高度与背景色可配置、卡内滚动隐藏滚动条、字数、同步状态、冲突选择）
      MemoMarkdown.jsx    备忘录 Markdown 安全渲染：常用 Markdown 子集，保留正文空白行，输出 React 元素（不用 dangerouslySetInnerHTML），原始 HTML 按文字显示
      memoFormat.js       备忘录快捷键选区格式化纯函数：加粗/斜体/代码/删除线/链接/列表/引用，计算替换区间与恢复选区
      ManageSheet.jsx     卡片管理工作台：左树右列表（收录 / 批量 / 搜索 / 上下移按钮排序 / 批量移动 / 自动取名 / 手动上传、清除、重新抓取与按分组刷新图标）
      FolderBrowser.jsx   子分组浏览浮层（面包屑 + 磁贴）
      Popover.jsx         锚点定位浮层（⋯ 菜单等，portal 渲染、防裁剪防遮挡；实测内容尺寸定位与翻转，不用估算高度）
      GateScreen.jsx      登录门
  hooks/
    useCollection.js      云数据层（全部业务规则在此：认证、主数据手动上传/下载、冲突确认、备忘录文本快速通道、本地缓存读写、CRUD、撤销）
    useContentEngine.js   诗词引擎（分类加载、词库合并按 rev 感知、洗牌轮播）
  services/
    collection.js         数据契约纯函数（树操作、safeUrl 白名单、搜索展平、poemLib 词库操作与归一）
    bookmarks.js          书签导入（Netscape HTML 解析、去重合并）
    contentEngine.js      诗词源（12 分类按需 chunk + 用户词库合并）
    localCache.js         本地缓存适配：localStorage 快读 + IndexedDB 大容量兜底，按 uid 分槽（主数据 / 备忘录文本）
    background.js         页面背景：内置图/缩略图/自定义背景 Cache Storage 缓存、本机图片压缩、自定义背景上传与版本缓存
    meta.js               网页标题代理客户端
    constants.js          端点 / 引擎 / 主题常量
worker/src/worker.js       同步 API 全部实现（部署源）
worker/wrangler.toml       Worker 运行配置（不含密钥，随仓库维护）
```

## 三、关键设计决策（为什么是现在这样）

### 1. 看板：列式布局（而非自由画布）

- 卡片按列排布、CSS 流式渲染：**零绝对定位、零高度测量、零结算算法**；云端布局为 5 个槽位的 id 有序列表
- 若采用自由画布（显式 `{x,y,w,h}` 坐标 + 绝对定位），必须配套「逐卡实测高度 → 重力整理（O(n²)）→ 全卡带过渡动画重排」的闭环才能防重叠，任何交互都会触发一遍，交互流畅度无法保证；且坐标在换设备/换列数时需换算，重叠缺陷频发
- 结论：流畅度优先，选择列式；代价是放弃自由摆放与逐卡拉伸（iframe 高度经 ⋯ 菜单设定：四档预设或自定义像素值 200-2000）

### 2. 拖拽：自研指针几何，不依赖 dnd-kit

- dnd-kit 的落点检测依赖 IntersectionObserver 测量可放置矩形；且带来额外包体
- 自研方案：悬停列 = x 落入的等宽区间；插入位 = 指针越过各卡中点。纯几何、零依赖、全平台一致
- 容器宽度监听只用 ResizeObserver，且仅在自动列数档位（5/4/3/2/单列）变化时更新状态；拖拽直接写样式、不走 rAF——实现更少且足够流畅，拖拽更新有相等性守卫，不会渲染风暴
- 待办清单卡的**卡内条目拖拽**沿用同一思路（把手 setPointerCapture + 行中点判定 + 本地让位序渲染，松手一次落库），与看板拖拽天然隔离——卡片排序只认 `.board-widget-header`，磁贴拖拽只从 `.bt` 发起，卡内拖拽只从条目把手发起
- 磁贴跨分组拖拽复用同一套几何判点：目标 = 指针下的分组卡（data-drop-folder 标明当前可见子分组），插入位 = 目标磁贴网格的行列中点；浮层用 DOM 克隆跟手，不触发 React 重渲染；松手后经 `moveNode` 一次落到目标分组指定位置
- 子分组标签排序在同一组件内完成：本地预览顺序 + 松手一次 `reorderNode` 落库

### 3. 同步：主数据手动整份覆盖，备忘录文本独立快速通道

- 主数据（收藏/卡片/设置/词库/布局）完全手动：打开只读本地缓存，编辑只写本地，只有用户点「上传到云端」才 PUT、点「从云端恢复」才 GET；原先的快慢层防抖、关页兜底、失败定时重试全部移除。目标是最小化 Cloudflare 请求、让打开页面零网络（备忘录除外）
- 备忘录文本是高频小块数据，单独存 R2 对象 `pt/memos/<uid>.json` 并走 `/api/memos`（独立 ETag/CAS/乐观锁）；每次页面可见打开/刷新只做一次条件 GET（卡片集合变化时再校验），文本停止输入约 500ms 后自动 PUT。主数据保存不会推进备忘录版本，备忘录保存也不会推进主数据版本，避免互相把对方的未上传修改卷进冲突
- 主数据仍为整份覆盖；冲突由既有 R2 CAS + `savedAt` 乐观锁检测，用户手动上传遇 409 时明确确认「以本地覆盖」或改用「从云端恢复」；备忘录冲突在卡片内独立处理
- 本地缓存按 uid 分槽：localStorage 优先（同步快读），写满/写入失败时写 IndexedDB（主数据上限 8MB 超过 localStorage 约 5MB 配额）；未上传修改（dirty）持久化
- 所有模块无周期定时器：没有健康检查轮询、没有后台 service worker、没有 WebSocket；错误重试改为事件驱动（备忘录联网恢复/再次编辑；主数据纯手动）
- 详见 `sync-and-data.md` 第二、三节

### 3b. iframe：浏览器原生缓存 + 离屏卸载

- iframe 跨标签页/跨页面缓存只看目标站点的 HTTP 缓存头；插件不新增全站权限、不做服务器代理（避免权限扩张与 Cloudflare 用量/兼容性成本）
- 仍保留懒挂载与错峰加载；离开视口约 1.5–2 屏后卸载 iframe 释放内存，滚回时重新挂载并争取命中浏览器缓存；preconnect 仅靠近视口时生效；逐卡「保持加载」可选（默认关闭）

### 4. 会话与密码：无状态令牌 + 派生密钥

- 明文密码永不出本机（PBKDF2 600k + 挑战应答），服务端无密码可泄
- 无状态令牌零存储、天然水平扩展；代价是不可吊销（无改密码功能）

### 5. 代理而非直连：favicon / title

- 浏览器跨域读不了第三方页面标题/图标（CORS）；国内直连 Google/DDG 图标服务不可靠
- 页面打开不再自动请求图标；仅管理工作台手动刷新时按需调用 Worker（公共站）或浏览器直连（内网/其他兜底），成功后将图标裁边压缩为 96×96 PNG 存入书签 `favicon`（`faviconSource` 记录 manual/fetch），后续直接展示已保存图标，不再产生图标网络请求；手动上传图标同样走本地压缩
- Worker 统一代理 + R2 缓存 30 天 + 限流；回源并发请求站点 `/favicon.ico`、Google s2(128)、DuckDuckGo，先到可用图片者胜；都失败再抓书签目标页面 `<link rel="icon">` / apple-touch-icon（含 `data:image` 内联图标，按页面路径区分同域多应用，页面解析超时 4s）兜底；主力图标最大边 <64px（如仅 16/32px 的 favicon.ico）时，再读页面声明尝试升级为 SVG / 大图；使用浏览器 UA，并按文件头识别图片（容忍站点 MIME 标错）；本机/内网主机跳过 Worker，由浏览器直连 `/favicon.ico`、`/favicon.svg`、`/apple-touch-icon.png` 兜底；v7 R2 前缀与客户端 `v=7` 参数用于丢弃此前的慢/错/模糊缓存
- 手动触发区分缓存策略：批量「刷新本组图标」用稳定 URL 走浏览器 HTTP 缓存，未命中再由 Worker 读 R2；单站暂无图标重试会附时间戳绕过浏览器 404 缓存（仍复用 Worker/R2）；单站对已有图标点刷新传 `refresh=1` 强制回源；图标值及来源均未变化时不触发云端保存；成功后直接覆盖书签里保存的图标；图片无法转成 data URL 时（如本地站点跨域限制）退而保存可显示的直连 URL

### 6. 请求超时与登录重试：手动 AbortController + 换挑战重试

- 超时不用 `AbortSignal.timeout`：iOS 第三方浏览器（Edge/Chrome iOS 等 WKWebView 壳）里该信号不触发，请求被网络黑洞吞掉时 fetch 永不落定——登录曾永久卡在「正在登录…」且无任何报错（2026-10 线上实锤）
- 登录链路网络级失败自动换新挑战整体重试一次：直连 Cloudflare 边缘偶发黑洞，两次尝试把单次点击成功率从 p 提到 1−(1−p)²；确定性结果（400/401）不重试
- 排障通道：网页版带 `?debug=1` 打开激活页面内调试控制台（fetch/PBKDF2 计时 + 异常捕获 + 一键复制），是无 Mac 时排查 iOS Safari/WKWebView 的唯一 console（见 AGENTS「改动后验证」）

## 四、性能策略清单

| 策略 | 位置 | 收益 |
|---|---|---|
| 卡片组件 memo 化 | widgets.jsx | 开菜单/弹窗不再全树重渲染 |
| 主数据完全手动同步（无自动校验/上传） | useCollection | 打开新标签页零主数据请求；写入只在用户点上传时发生，Workers/R2 消耗最低 |
| 备忘录文本独立轻量对象 + 可见时单次条件 GET | useCollection / worker | 新开/刷新可达近实时；304 只读 R2 元数据，其他数据仍低频/手动 |
| 本地缓存按 uid 分槽：localStorage 快读 + IndexedDB 兜底 | localCache.js / useCollection | 大数据（>5MB）也能离线打开直接展示，不会因配额静默丢缓存 |
| `content-visibility: auto` | .board-card CSS | 视口外卡片跳过渲染 |
| iframe 懒挂载（滚入 ±300px 才加载）+ 挂载错峰（多部件逐个拉起）+ 离屏卸载 | IframeWidget | 首屏只加载可见部件；长时间滚动多个 iframe 不再累积内存 |
| 不打包、不预加载 webfont，直接使用浏览器系统字体；诗词标题使用系统楷体/宋体字体栈并加粗 | Tailwind preflight（App.css） | 首屏少约 2.3MB 字体资源，避免字体缺字与源文件依赖；标题有书法感又不增加网络请求 |
| 拖拽直接改样式 + 相等性守卫 | BookmarkBoard | 拖拽零渲染风暴 |
| GET 带 ETag → 304 | useCollection + worker | 开新标签页未变化时零流量 |
| 静态资产 immutable 一年缓存 | worker | 冷启动免回源 |
| HTML no-store | worker | 发版即时生效 |
| 内置/自定义背景与设置缩略图写入 Cache Storage | background.js / App.jsx / SettingsModal | 版本未变化时切换/重开/刷新不重复下载；自定义背景只占一个 R2 对象 |
| 诗词分类按需 chunk | contentEngine.js | 只加载启用的分类 |
| 词库修改=隐藏+覆盖（不动内置语料） | poemLib（collection.js） | 内置语料包升级不丢用户修改；rev 单调递增驱动轮播重洗，免全量比对 |
| 低频界面懒加载（设置弹窗/搜索浮层/管理工作台/子分组浏览） | React.lazy 拆 chunk | 主包瘦身约三成，新标签页首帧更快；点开对应功能才有一次性加载 |
| iframe 靠近视口才 preconnect | IframeWidget | 不预先为所有离屏卡片建立连接，减少空闲连接/内存 |
| 取消 30s 保存失败重试与全部自动保存定时器 | useCollection | 无持续定时器/周期请求；离线只影响下次手动上传 |
| 自动列数仅在档位变化时更新 | BookmarkBoard / grid.js | 窗口同档位缩放不触发看板重渲染 |
| 磁贴列数随看板列数映射 + 容器查询缩放 | App.css | 分组卡内行数按 5→3 / 4→4 / 3→6 / 2→8 映射，窄卡片内自动缩小间距与图标 |
| 磁贴拖拽浮层零重渲染 | BookmarkBoard | 拖动中只直接改 DOM transform，仅目标分组变化时更新一次高亮 |

## 五、Worker 与存储

- Worker 名 `proton-collect-sync`，自定义域 sync.pathmemos.com；`worker/wrangler.toml` 已入库（运行配置，不含密钥），兼容日期以该文件为准
- R2 键布局：`pt/accounts/<uid>.json`（账号）、`pt/data/<uid>.json`（最新主数据）、`pt/memos/<uid>.json`（备忘录文本）、`pt/backgrounds/<uid>.bin`（自定义背景，每账号一张）、`pt/favicons/v7/<domain>[@<path-hash>].bin`、`pt/titles/<hash>.json`
- 绑定：`BUCKET`(R2)、`ASSETS`(静态资产，**必须显式 binding 且 run_worker_first=true**——缺省不注入 env.ASSETS、资产直出绕过 Worker，详见 AGENTS 部署节)、`SYNC_TOKEN`(云端 secret，会话/挑战签名)
- 静态资产：Worker 托管 dist-web；`/assets/*` 一年 immutable，HTML no-store
- 本地全量自测：`node scripts/test-worker.mjs`（内存 R2 模拟）；线上冒烟：`node scripts/test-auth.mjs`

## 六、部署与分发（详见 AGENTS.md）

- 网页版 + Worker：`./deploy-web.sh`（控制机本地构建 → 本机 `wrangler deploy`；运行时只在 Cloudflare，不再使用 192.168.1.44 构建机）
- 扩展本地：`pnpm build`（带 key 固定 ID）；**商店包：`STORE_BUILD=1 pnpm zip`**（无 key，商店重签名）
- 扩展分发仅通过 Chrome/Edge 商店（无自更新渠道）
- 发版次序与检查清单见 AGENTS「发版与商店提交」

## 七、测试策略

- **Worker**：mock R2（含条件写语义）跑全部端点断言，改 worker 必跑
- **线上协议**：test-auth.mjs 随机测试账号对生产冒烟
- **前端**：双端手工回归（清单在 AGENTS「改动后验证」）
- 开发注意：网页版 dev server **直连生产云**，用一次性测试账号
