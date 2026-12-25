# AGENTS.md —— PoetryTab · AI 使用说明

古诗词 + 收藏看板 + 云同步的新标签页产品。一套 React 代码双端发布：Chrome 扩展（WXT）与网页版（Vite），云端为 Cloudflare Worker（sync.pathmemos.com）+ R2。AI 的职责主要是开发、构建、双端验证与部署。

**业务文档（不读代码理解产品）**：`docs/product-guide.md`（功能与行为规则）· `docs/sync-and-data.md`（账号/同步/冲突/数据结构）· `docs/architecture.md`（架构与设计决策）· `docs/store-listing.md`（商店上架材料）。

## Spec 规范驱动开发（文档即规范，必读）

本仓库以文档为单一事实来源（Single Source of Truth）：**文档描述的是产品的「应有行为」，代码是实现**。任何修改必须让两者保持一致，禁止「只改代码不留文档」的暗改。

**工作流**：

1. **Spec 先行**：涉及用户可感知的行为、交互、数据契约变更时，先在对应文档里写清目标行为（作为本次变更的验收标准），再动代码
2. **实现**：按文档实现，保证双端构建通过（浏览器验证由用户执行，见「改动后验证」）
3. **回写与自查**：完成后逐条对照下表，把变更同步回写到所有受影响的文档；同一提交应包含代码 + 文档

**变更类型 → 必须回写的文档**：

| 改了什么 | 必须同步更新 |
|---|---|
| 用户功能 / 交互 / 快捷键 / 移动端行为 | `docs/product-guide.md`（+ README 功能特性段） |
| 同步行为 / 冲突规则 / 认证 / API / 数据结构 | `docs/sync-and-data.md`（唯一权威）+ README 数据契约摘要；代码同步：`services/collection.js` + `hooks/useCollection.js` + `worker/src/worker.js` |
| 架构 / 模块职责 / 技术选型 / 性能策略 | `docs/architecture.md`；**模块/文件增删只改 architecture「模块职责」节**（全仓唯一逐文件清单） |
| 发版流程 / 商店材料 / 版本策略 | `docs/store-listing.md` + AGENTS「发版与商店提交」 |
| 构建 / 部署 / 测试等仓库操作流程 | AGENTS.md 对应章节 |
| 界面截图级变化（商店素材过期） | 在 `docs/store-listing.md` 标注「截图需重截」 |

**验收红线**：交付自查时逐项问「这个行为在文档里能查到吗」——查不到就是文档欠账，必须补；发现文档与代码不一致时，先确认哪个是预期行为，修齐后才能提交。

## 常用命令（本目录，包管理器用 pnpm）

```bash
pnpm install        # 首次
pnpm dev            # 扩展开发模式（浏览器加载 .output/chrome-mv3，热更新）
pnpm build          # 构建扩展 → .output/chrome-mv3（带 key 固定扩展 ID，本地加载用）
pnpm build:web      # 构建网页版 → dist-web
pnpm zip            # 扩展分发 zip（带 key）
npx vite --config vite.web.config.mjs   # 网页版本地开发服务器（注意：直连生产云同步，写真实数据——开发验证一律用一次性测试账号，如 opt-chk-<随机>；测试账号不回收，生产 R2 会累积测试数据）
node scripts/test-worker.mjs  # Worker 本地全量自测（内存 R2，无需部署）
node scripts/test-auth.mjs    # 线上认证协议自测（注册/挑战/登录/数据读写/越权，随机测试账号）
node scripts/release.mjs [版本号]  # 一键发布：测试→构建→部署→线上校验→冒烟→商店包（详见「发版与商店提交」）
```

## 部署

- **网页版 + 同步服务**：一条 `./deploy-web.sh` 完成——**在控制机本机**构建 dist-web → 归位入口 HTML/图标 → `wrangler deploy --config worker/wrangler.toml`。不再使用远程构建机 `192.168.1.44`；凭据从控制机 `/root/.secrets.env` 读取（含 `CLOUDFLARE_API_TOKEN`，不输出、不入库）；`SYNC_TOKEN` 为 Cloudflare 云端 secret，不入库。
- **worker/wrangler.toml（已入库，运行配置）**：Worker 名 `proton-collect-sync`、R2 桶名 `proton-collect-sync`、`[assets] directory="../dist-web" binding="ASSETS" run_worker_first=true`（**binding 必须显式写**，缺省不注入 `env.ASSETS`，静态分支会 500；run_worker_first 让 no-store/immutable 头生效）、路由 `sync.pathmemos.com` custom_domain、`[observability] enabled=true`（Workers Logs 保留 3 天，dash → Worker → Logs 可查历史请求日志；API 查询需 token 另带 observability 权限）、`SYNC_TOKEN` 为云端 secret、兼容日期以文件为准。控制机需有 `wrangler` CLI（部署脚本会检查）。
- **扩展分发**：仅通过 Chrome/Edge 商店（无自更新渠道）。

## 发版与商店提交

**一键发布**（把全流程固化为脚本，避免漏步骤——尤其「改完忘记部署」）：

```bash
node scripts/release.mjs [版本号]     # 版本号可省略（按当前版本发布）；--skip-live-smoke 跳过线上冒烟
```

### 使用方式

**参数与选项**：

| 用法 | 说明 |
|---|---|
| `node scripts/release.mjs 1.4.0` | 常规发版：先把 `1.4.0` 写入 package.json，再走全流程（版本必须大于商店在售版本） |
| `node scripts/release.mjs` | 不带版本号：按 package.json 当前版本发布（适合「代码已提交、只差部署」的场景） |
| `node scripts/release.mjs 1.4.0 --skip-live-smoke` | 跳过第 5 步线上冒烟（本机网络不佳时；健康检查+资产校验仍会执行） |
| 与当前版本相同的版本号会报错中止 | 防止忘改版本直接发布（商店会拒收同版本包）；确要重发同版本请先自行改 package.json |

**典型场景**：

```bash
# 场景一：功能开发完，发新版本（最常用）
node scripts/release.mjs 1.4.0

# 场景二：只改了文档/注释，无需升版本，重新部署线上
node scripts/release.mjs

# 场景三：本机到 Cloudflare 网络不稳（冒烟总失败时）
node scripts/release.mjs 1.4.1 --skip-live-smoke
```

**脚本自动执行的内容（按序，任一必需步骤失败立即中止，不会带病发布）**：

1. 版本号写入 package.json（若传参）
2. Worker 自测：`node scripts/test-worker.mjs` 全绿才继续
3. 双端构建：`pnpm build` + `pnpm build:web`
4. 部署：`./deploy-web.sh`（网页版 + Worker 同批；改了 API 协议/错误码/数据结构必须同批，新旧混搭会行为错乱）
5. **线上校验**：抓取线上 HTML，确认已引用本次构建的资产指纹 + `/api/health` 检查（防止「部署没生效还继续走」）
6. 线上冒烟：`node scripts/test-auth.mjs`（自动重试 3 次取最好结果）
7. 商店包：`STORE_BUILD=1 pnpm zip` → 解包抽查 manifest（无 `key`、版本一致、permissions 正确）

**失败处置对照**：

| 中止步骤 | 含义与处置 |
|---|---|
| 步骤 1 版本号报错 | 版本格式非法或与当前相同——改一个更大的版本号 |
| 步骤 2 Worker 测试失败 | 服务端逻辑被改坏，修复后重跑 |
| 步骤 3/4 构建或部署失败 | 看 vite/wrangler 报错输出修复；部署失败不涉及线上（线上版本不受影响） |
| 步骤 5 线上校验失败 | 部署命令成功但线上没更新（权限/缓存/服务器问题）——**禁止继续**，排查 deploy-web.sh |
| 步骤 6 冒烟告警（不中止） | 大概率本机网络抖动；打开线上站确认可用即可继续上传商店 |
| 步骤 7 包校验失败 | STORE_BUILD 未生效或 manifest 异常——检查 wxt.config.js 与版本号 |

**脚本完成后仍需人工**（脚本无法替代）：

1. 按「改动后验证」在 Windows Chrome 本地扩展手工回归：登录 → 建分组/子分组 → 批量收录 → 拖拽（列内+跨列+磁贴跨分组+子分组标签排序）→ 分组卡内磁贴行数随看板列数映射（5→3、4→4、3→6、2→8，手机单列→4）（见「改动后验证」）
2. git 提交推送（版本号变更 + 本次发布说明）
3. 商店上传 zip 并更新权限/数据使用说明（如有变化）

### 要点

- 本地构建（`pnpm build`）带 key 固定扩展 ID；商店构建（脚本内 `STORE_BUILD=1`）剔除 key，由商店重新签名（扩展 ID 与本地不同）
- 商店审核要点：`bookmarks` 权限需填用途说明（「导入浏览器书签」功能，仅在用户主动点击导入时读取）；数据使用声明如实勾选（收藏数据同步到自有服务器 sync.pathmemos.com，不与第三方共享）；新增权限会触发更严格审核
- `store/` 目录是商店素材（截图 1280×800、图标）；提交前截图需与当前界面核对，不符则重截
- **扩展分发**：`pnpm build` 后加载 `.output/chrome-mv3`，或 `pnpm zip` 出包；本地验证按「改动后验证」同步到 Windows 预览目录。云同步端点 URL 内置于构建产物（`src/pages/newtab/services/constants.js` 的 `CLOUD_SYNC.url`）；会话令牌为登录后运行时下发（PBKDF2 派生 authKey → 服务器会话令牌，存 localStorage `pt.session`），构建产物中不含任何静态 token。

## 代码结构（改哪里）

> 逐文件职责的唯一清单见 `docs/architecture.md`「模块职责」；此处仅目录级速查。

```
src/pages/newtab/    核心共享 React 应用（扩展与网页版同一套代码）：
                     App.jsx（页面组装）· components/（BookmarkBoard 看板编排 · BookmarkSearch · SettingsPanel · board/ 子模块）·
                     hooks/（useCollection 云数据层 · useContentEngine 诗词引擎）· services/（collection 数据契约 · localCache 本地缓存 ·
                     background 页面背景缓存/上传 · contentEngine 诗词源 · bookmarks 书签导入 · meta 标题代理 · constants 常量）· grid.js（列数与槽位）
src/platform.js      平台适配层：openUrl / getBrowserBookmarks（扩展端 chrome.bookmarks）
entrypoints/newtab/  扩展新标签页入口（WXT）
web/                 网页版入口；vite.web.config.mjs 为其构建配置
worker/src/worker.js 同步 API（部署源；改动后跑 node scripts/test-worker.mjs）
worker/wrangler.toml Worker 运行配置（不含密钥，随仓库维护）
```

## 改动后验证（Windows Chrome 本地扩展，由用户执行）

### 验证通道（固定约定）

- **目标环境**：**Windows 上的 Chrome**；验证方式为**本地加载已解压扩展**（`chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」）。不使用商店包，也不用线上网页版验收。
- **固定预览目录**：`C:\Users\chenp\poetrytab-preview\`（根目录含 `manifest.json`）。控制机可通过 `ssh windows` 免密访问；该目录已建立并同步了当前构建。
- **每次修改后的交付**：控制机完成 `pnpm build` 后，把 `.output/chrome-mv3` 覆盖同步到预览目录：
  ```bash
  ssh windows 'New-Item -ItemType Directory -Force -Path "C:\Users\chenp\poetrytab-preview" | Out-Null'
  scp -r .output/chrome-mv3/. windows:C:/Users/chenp/poetrytab-preview/
  ```
  同步完成后由用户在扩展管理页点击该扩展的「重新加载」，再打开新标签页手动验证。若构建产物删过文件，先清空预览目录再全量复制。
- **测试账号**：本地扩展连接的是生产云同步，必须使用一次性测试账号（如 `opt-chk-<随机>`），不要登录真实账号。
- **自动化边界**：用户明确要求**不做 Playwright/E2E 自动化，也不以网页版临时预览 URL 作为验收通道**；每次改动都由用户手动验证。AI 不自行进行浏览器回归；`node scripts/test-worker.mjs` 等 Worker/发布门禁仍按本文件其他章节执行。若 Windows 或预览目录临时不可达，先与用户沟通，不要擅自切换验证通道。

**分工约定：AI 开发完成 = 代码完成 + 双端构建通过（`pnpm build` / `pnpm build:web`）+ 相关文档已回写 + `.output/chrome-mv3` 已同步到 Windows 预览目录，到此为止。AI 不替用户做浏览器验证/回归，直接汇报改动点与手工验证步骤，验证由用户执行。**

- 线上排障：网页版的页面内网络日志**永远开启**（fetch/PBKDF2 起止与耗时、JS 异常写入 localStorage `pt.netlog` 环形缓冲，最近 60 条，不含用户数据）——失败后带 `?debug=1` 打开（如 `https://sync.pathmemos.com/?debug=1`）会显示面板并**回放此前记录**，一键复制，用于无 Mac 时排查 iOS Safari/Edge 等 WKWebView 设备；应用侧可通过 `window.__ptDebugLog()` 上报关键事件

- 汇报时建议附：改动了什么、用户应重点验证哪些交互（可参考下方手工回归要点）
- Worker 自测与发布门禁由 `node scripts/release.mjs` 自动执行（test-worker / 线上校验 / 冒烟），属发布流程而非开发验证
- 手工回归要点（供用户验证参考）：登录门 → 建分组/子分组 → 批量收录 → 进入页面不自动抓取图标、缺图标显示字母 → 设置→外观→图标大小切换小/中/大/特大、背景图片选择/切换/关闭（刷新后缓存复用，含自定义上传/替换/再次选择） → 分组图标上传（透明 PNG 圆角裁剪无外框）、单站「刷新图标」与工具栏「刷新本组图标」（手动图标保留、进度提示）→ 分组子分组标签并入标题行右侧且可横向滚动/拖拽排序 → 待办卡无标题、顶部「未做 / 已做」双页签带顶部留白，右上角按钮默认不显示、移入/聚焦才浮出；默认无底部输入栏，悬停出现 ＋ 弹窗添加并落回未做页签；切换页签（默认未做、已做不混入、页签始终可点）、勾选/勾回、内部滚动、每卡 ⋯ 切换 6 个底色预设；顶部空白区可拖动卡片；FAB 新建待办直接创建无标题弹窗 → 拖拽（列内 + 跨列 + 磁贴跨分组 + 子分组标签排序）→ 切换看板列数时磁贴每行数量映射正确（5→3、4→4、3→6、2→8）→ 同列数下缩窄窗口间距/图标收缩 → iframe 标题栏悬停浮现、离屏较远自动卸载并滚回重载、⋯ 开启「保持加载」 → 卡片右上角操作按钮默认隐藏、悬停或聚焦才出现 → 打开网址默认当前标签页/可切换新标签页 + Ctrl/⌘ 点击强制新标签 → 刷新/新开标签页缓存复用
- **本轮重点手工验证（手动主数据 + 备忘录 + 背景）**：① 改主题/加书签/拖卡片后刷新：改动仍在、角落提示「本地有未上传修改」，未点上传前另一终端不出现，点「上传到云端」后才出现；② 关闭/重开页面主数据不发网络请求（无缓存或新设备兜底 GET 除外），设置中不再有「启动校验频率」；③ 两台设备同一账号：A 上传后 B 点「从云端恢复」才更新，B 本地 dirty 时先确认丢弃；④ 添加备忘录卡（卡片本身要手动上传），输入文本约 0.5s 后「已同步」，另一终端新开/刷新约 1s 内可见；⑤ 两台设备同时改同一备忘录：后改者出现云端冲突，卡片内「以本地为准/载入云端」可解，不静默覆盖；⑥ 删除备忘录卡片（可撤销）后文本仍在；导出备份含 `memoTexts`，恢复后主数据仅本地、备忘录文本自动同步；旧备份无备忘录字段时保留现有卡片与文本；⑦ 注册/导入书签/恢复备份后仅提示手动上传；⑧ iframe 离屏卸载与「保持加载」；⑨ 退出登录有 dirty 时确认、缓存按账号保留与重新登录恢复；⑩ 备忘录 Markdown：有内容默认预览，点击内容/底部「编辑」切回编辑，编辑时底部「预览」或点击卡片外自动渲染；验证标题、无序/有序列表（圆点/编号）、代码、链接、图片、任务列表、正文中间空行保留且首尾空行裁掉，原始 HTML 不执行；⑪ 备忘录快捷键：编辑态选中文字按 ⌘/Ctrl+B/I/E/K、Shift+X、Shift+7/8/9，确认标识与选区正确，撤销可回退；⑫ 设置→外观→背景图片：上传本机图片后页面显示、刷新仍显示；DevTools Network 确认版本未变化刷新不请求 `/api/background` 与 Unsplash 图片；上传新图覆盖旧图；切到预设/无图片后再选自定义能复用上次图；有图时顶部诗词与署名行可读；确认诗词标题为加粗书法感字体（本机可用楷体/宋体），不是细体；诗词区渐变遮罩已移除；⑬ 设置→外观→诗词字号：拖动滑块 18–48px，顶部标题即时变化；刷新保持；恢复默认回到 27px；上传主数据后另一设备同步字号；⑭ 设置→外观→诗词颜色：取色器选色后标题/署名颜色立即变化；切换主题颜色不再自动改变；刷新保持；上传主数据后另一设备同步颜色。
- 不做 E2E 自动化（用户明确要求每次手动验证）

## 云端数据契约（详见 docs/sync-and-data.md —— 唯一权威）

- 账号：PBKDF2 派生 authKey（明文密码永不上传）+ 挑战应答登录 + 30 天无状态会话令牌
- **主数据完全手动同步**：打开读本地缓存，不自动 GET；编辑只写本地（dirty 持久化），不自动 PUT；只有「上传到云端」PUT、「从云端恢复」GET；注册/导入书签/恢复备份也只落本地。主数据与备忘录缓存按 uid 分槽，localStorage 优先、写满落 IndexedDB（`services/localCache.js`）
- **备忘录文本独立快速通道**：`pt/memos/<uid>.json` + `GET/PUT /api/memos`（独立 savedAt/ETag/CAS，≤1MB、单条 ≤10000 字符）；页面可见打开/刷新只发一次条件 GET（卡片集合变化时再校验），文本自动防抖 500ms 保存；无轮询/WebSocket/后台定时器；冲突在卡片内选择本地/云端
- **自定义背景**：`pt/backgrounds/<uid>.bin`（每账号只保留最后一张，覆盖式）+ `GET/PUT /api/background`（≤8MB，按文件头识别 WebP/JPEG/PNG/GIF，拒绝 SVG）；主数据 `settings.bgImage`/`bgImageVersion` 只记选择与版本；客户端 Cache Storage 按 uid+版本缓存，版本未变化刷新不请求；上传后仍需手动上传主数据让其他设备拿到版本
- 主数据/备忘录各自整份覆盖 + `X-Base-SavedAt` 乐观锁（R2 条件写原子 CAS）；409 不静默覆盖，由用户确认以本地覆盖或从云端恢复；同浏览器多标签页仅主数据手动上传成功后经 BroadcastChannel 广播，备忘录不广播（已打开页面不实时更新）
- 铁律：Worker 把 data 当不透明 JSON 存取（只校验体积与顶层 folders 形状），字段兼容由客户端 `ensureShape` 单点负责；**仲裁完成前不存在任何静默覆盖云端的路径**
- 改数据结构：按「变更类型 → 必须回写的文档」表执行（collection.js / useCollection.js / worker.js / sync-and-data.md / README 摘要），并考虑旧数据兼容
- 静态资源：`/assets/*`（带 hash）由 Worker 设 `Cache-Control: immutable` 一年缓存，HTML 保持 no-store
- 账号删除 runbook（用户邮件申请时）：删除该 uid 的四组键 `pt/accounts/<uid>.json`、`pt/data/<uid>.json`、`pt/memos/<uid>.json`、`pt/backgrounds/<uid>.bin` 即完成（历史快照已下线）

## 注意

- 用户以 ID + 密码登录（密码只本地派生、明文永不上传）。不要在日志、提交、示例中输出任何真实用户 ID 的收藏数据
- 版本号在 `package.json`（扩展 manifest 继承它）
- `node_modules/`、`.output/`、`dist-web/` 等构建产物不入库；隐私相关说明见 `public/privacy.html`（随网页版部署上线）
