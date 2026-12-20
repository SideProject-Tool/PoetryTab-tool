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
- **平台差异收敛在 `src/platform.js`**：`openUrl`（扩展 chrome.tabs / 网页 window.open）、`getBrowserBookmarks`（仅扩展，读 chrome.bookmarks）、`getHistory`（仅扩展，读 chrome.history，仅本机）
- 数据双向互通：扩展里改的收藏，网页版登录同 ID 即见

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
      widgets.jsx         卡片部件（memo 化）：分组卡（子分组标签并入标题行并可直接拖拽排序、已保存图标圆角展示）/ iframe 卡（⋯ 菜单、懒挂载、标题栏悬停浮现）/ 待办清单卡（无标题、未做/已做页签、操作悬停浮现、悬停 + 弹窗新增、卡片底色预设、行内编辑、卡内把手拖拽）/ 浏览历史卡（仅扩展版，本机 chrome.history 实时查询）
      ManageSheet.jsx     卡片管理工作台：左树右列表（收录 / 批量 / 搜索 / 上下移按钮排序 / 批量移动 / 自动取名 / 手动上传、清除、重新抓取与按分组刷新图标）
      FolderBrowser.jsx   子分组浏览浮层（面包屑 + 磁贴）
      Popover.jsx         锚点定位浮层（⋯ 菜单等，portal 渲染、防裁剪防遮挡；实测内容尺寸定位与翻转，不用估算高度）
      GateScreen.jsx      登录门
  hooks/
    useCollection.js      云数据层（全部业务规则在此：认证、保存管线、冲突仲裁、CRUD、撤销）
    useContentEngine.js   诗词引擎（分类加载、词库合并按 rev 感知、洗牌轮播）
  services/
    collection.js         数据契约纯函数（树操作、safeUrl 白名单、搜索展平、poemLib 词库操作与归一）
    bookmarks.js          书签导入（Netscape HTML 解析、去重合并）
    contentEngine.js      诗词源（12 分类按需 chunk + 用户词库合并）
    meta.js               网页标题代理客户端
    constants.js          端点 / 引擎 / 主题常量
worker/src/worker.js       同步 API 全部实现（部署源）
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

### 3. 同步：整份覆盖 + 强制仲裁，而非合并

- 字段级/CRDT 合并对该产品体量是过度设计；整份覆盖 + R2 条件写 CAS + savedAt 乐观锁已把「静默丢数据」概率压到零
- 仲裁规则确保**用户永远明确知道哪份胜出**（详见 `sync-and-data.md` 第三节）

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
| 快慢双通道保存 + 启动新鲜窗 | useCollection | 云端请求数降约七成（省 Workers/R2 配额；关页 keepalive 兜底不丢改动） |
| `content-visibility: auto` | .board-card CSS | 视口外卡片跳过渲染 |
| iframe 懒挂载（滚入 ±300px 才加载，会话内不重载）+ 挂载错峰（多部件逐个拉起） | IframeWidget | 新标签页首屏只加载可见部件，且不并发挤占主线程/网络 |
| font-display: optional + JS 预加载字体 | index.jsx / fonts.css | 重复打开零换字闪烁，首访尽早并行抓取 |
| 拖拽直接改样式 + 相等性守卫 | BookmarkBoard | 拖拽零渲染风暴 |
| GET 带 ETag → 304 | useCollection + worker | 开新标签页未变化时零流量 |
| 静态资产 immutable 一年缓存 | worker | 冷启动免回源 |
| HTML no-store | worker | 发版即时生效 |
| 江西拙楷字体子集化（subset-zhuokai.mjs） | assets/fonts | 字体只含实际用字 |
| 背景图片下载后写入 Cache Storage | App.jsx | 切换/重开新标签页直接读本地缓存，不重复下载，也不占 Worker |
| 诗词分类按需 chunk | contentEngine.js | 只加载启用的分类 |
| 词库修改=隐藏+覆盖（不动内置语料） | poemLib（collection.js） | 内置语料包升级不丢用户修改；rev 单调递增驱动轮播重洗，免全量比对 |
| 低频界面懒加载（设置弹窗/搜索浮层/管理工作台/子分组浏览） | React.lazy 拆 chunk | 主包瘦身约三成，新标签页首帧更快；点开对应功能才有一次性加载 |
| iframe 挂载即 preconnect | IframeWidget | 滚入视口前完成 DNS/TLS 握手，iframe 加载体感更快 |
| 启动校验频率可配置 | settings.syncFreq | 请求量与跨设备新鲜度自选平衡（默认 1 天；10 分钟 / 30 分钟 / 1 小时 / 6 小时 / 1 天）；数据安全始终由 409 仲裁兜底 |
| 304 也刷新 `fetchedAt` | useCollection | 确认云端未变化后更新缓存新鲜度，后续新标签页在同一频率内直接复用缓存、不再重复请求 |
| 自动列数仅在档位变化时更新 | BookmarkBoard / grid.js | 窗口同档位缩放不触发看板重渲染 |
| 磁贴列数随看板列数映射 + 容器查询缩放 | App.css | 分组卡内行数按 5→3 / 4→4 / 3→6 / 2→8 映射，窄卡片内自动缩小间距与图标 |
| 磁贴拖拽浮层零重渲染 | BookmarkBoard | 拖动中只直接改 DOM transform，仅目标分组变化时更新一次高亮 |

## 五、Worker 与存储

- Worker 名 `proton-collect-sync`，自定义域 sync.pathmemos.com（`wrangler.toml` 保存在部署机上、不入本仓库，兼容日期等以服务器配置为准）
- R2 键布局：`pt/accounts/<uid>.json`（账号）、`pt/data/<uid>.json`（最新数据）、`pt/favicons/v7/<domain>[@<path-hash>].bin`、`pt/titles/<hash>.json`
- 绑定：`BUCKET`(R2)、`ASSETS`(静态资产，**必须显式 binding 且 run_worker_first=true**——缺省不注入 env.ASSETS、资产直出绕过 Worker，详见 AGENTS 部署节)、`SYNC_TOKEN`(云端 secret，会话/挑战签名)
- 静态资产：Worker 托管 dist-web；`/assets/*` 一年 immutable，HTML no-store
- 本地全量自测：`node scripts/test-worker.mjs`（内存 R2 模拟）；线上冒烟：`node scripts/test-auth.mjs`

## 六、部署与分发（详见 AGENTS.md）

- 网页版 + Worker：`./deploy-web.sh`（构建 → scp 构建机 192.168.1.44 → 服务器 wrangler deploy）
- 扩展本地：`pnpm build`（带 key 固定 ID）；**商店包：`STORE_BUILD=1 pnpm zip`**（无 key，商店重签名）
- 扩展分发仅通过 Chrome/Edge 商店（无自更新渠道）
- 发版次序与检查清单见 AGENTS「发版与商店提交」

## 七、测试策略

- **Worker**：mock R2（含条件写语义）跑全部端点断言，改 worker 必跑
- **线上协议**：test-auth.mjs 随机测试账号对生产冒烟
- **前端**：双端手工回归（清单在 AGENTS「改动后验证」）
- 开发注意：网页版 dev server **直连生产云**，用一次性测试账号
