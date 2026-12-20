/**
 * 卡片管理工作台（⋯ 打开）：
 * - 桌面端宽屏分栏：左侧分组树（子分组增删改 + 拖拽排序）、右侧工具栏 + 列表；手机自动全屏、树变横向 chips
 * - 列表交互：点行展开行内编辑；低频操作（打开/删除）收进行尾 ⋯ 菜单；鼠标移入行首出现上移/下移按钮排序
 * - 树交互：点行切换当前分组；移入子分组行用上移/下移按钮调整顺序（即卡片标签页顺序）；⋯ 菜单编辑/删除
 * - 菜单状态树/列表相互独立（根层级下同一子分组同时出现在树与列表，共用状态会串扰）
 * - 收录：右上「＋收录」在列表顶部插入编辑行（与编辑同一表单）；标题留空自动取网页标题
 * - 批量：工具栏「批量」展开多行录入层（一行一条），不遮挡列表
 * - 搜索：按标题/网址过滤当前列表（过滤时暂停排序）
 * - 图标：不再随每次打开自动抓取；书签行 ⋯ 支持上传/更换/清除/重新抓取，工具栏支持「刷新本组图标」（书签 fetch 图标批量刷新，手动上传的保留）；图标压缩为 96x96 PNG 存 favicon 随账号同步
 * - 删除：书签即删（底部撤销 toast 兜底）；含内容的子分组需在菜单内二次确认
 *
 * target: {type:"folder", id}
 */
import { useState, useEffect, useRef, useMemo } from "react";
import {
  IoTrashOutline as TrashIcon,
  IoCloseOutline as CloseIcon,
  IoCheckmarkOutline as CheckIcon,
  IoCreateOutline as EditIcon,
  IoEllipsisHorizontalOutline as MoreIcon,
  IoChevronUpOutline as UpIcon,
  IoChevronDownOutline as DownIcon,
  IoAddOutline as AddIcon,
  IoSearchOutline as SearchIcon,
  IoOpenOutline as OpenIcon,
  IoFolderOutline as FolderIcon,
  IoImageOutline as ImageIcon,
  IoReloadOutline as ResetIcon,
  IoRefreshOutline as RefetchIcon,
} from "react-icons/io5";
import { openUrl } from "../../../../platform";
import { findNode, safeUrl, isPrivateHost } from "../../services/collection";
import { CLOUD_SYNC, FAVICON_PROXY_VERSION } from "../../services/constants";
import { fetchPageTitle } from "../../services/meta";
import FolderBrowser from "./FolderBrowser";
import Popover from "./Popover";

const H_INTRO = "点「＋ 添加网站」添加；标题留空自动取网页名";

/** 批量文本解析：一行一条，支持「标题 网址」「纯网址」「[标题](网址)」；无效行跳过 */
function parseBatch(text) {
  const out = [];
  for (let raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let title = "";
    let url = "";
    const md = line.match(/^\[(.+?)\]\((\S+?)\)$/);
    if (md) {
      title = md[1];
      url = md[2];
    } else {
      const parts = line.split(/\s+/);
      const last = parts[parts.length - 1];
      if (parts.length >= 2 && /^([\w-]+\.)[\w.-]+/.test(last)) {
        title = parts.slice(0, -1).join(" ");
        url = last;
      } else {
        url = parts[0];
      }
    }
    const href = safeUrl(url);
    if (!href) continue;
    out.push({ title: title.trim(), url: href });
  }
  return out;
}

/** 当前分组下所有书签（含子分组） */
function collectBookmarkNodes(node) {
  const out = [];
  for (const child of node?.children || []) {
    if (child.children) out.push(...collectBookmarkNodes(child));
    else if (child.url) out.push(child);
  }
  return out;
}

/** 未填名称的条目：后台逐个取标题并回填（失败保持网址名） */
function fillTitles(items, ids, apply) {
  (async () => {
    for (let i = 0; i < items.length; i++) {
      if (items[i].title) continue;
      const t = await fetchPageTitle(items[i].url);
      if (t) apply(ids[i], { title: t });
    }
  })();
}

/** 本地图标文件 → 96x96 PNG data URL（裁掉透明/白底留白、保持比例、透明底），避免把原图过大写入云端数据 */
async function fileToFaviconDataUrl(file, size = 96) {
  const looksImage = file && (file.type.startsWith("image/") || /\.(ico|svg|png|jpe?g|webp|gif|bmp)$/i.test(file.name || ""));
  if (!looksImage) throw new Error("not-image");
  if (file.size > 5 * 1024 * 1024) throw new Error("too-large");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode"));
      el.src = url;
    });
    const sw = img.naturalWidth || size;
    const sh = img.naturalHeight || size;
    /* 先缩到最多 512px 扫描透明边（大图不占内存），裁掉透明留白后再缩到 96 方形画布 */
    const scanScale = Math.min(1, 512 / Math.max(sw, sh));
    const scanW = Math.max(1, Math.round(sw * scanScale));
    const scanH = Math.max(1, Math.round(sh * scanScale));
    const scan = document.createElement("canvas");
    scan.width = scanW;
    scan.height = scanH;
    const sctx = scan.getContext("2d", { willReadFrequently: true });
    if (!sctx) throw new Error("canvas");
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(img, 0, 0, scanW, scanH);
    let left = 0;
    let top = 0;
    let right = scanW - 1;
    let bottom = scanH - 1;
    try {
      const scanData = sctx.getImageData(0, 0, scanW, scanH);
      const data = scanData.data;
      /* 从四边向内泛洪去掉与边缘连通的近白背景；被轮廓包住的白色细节会保留 */
      const visited = new Uint8Array(scanW * scanH);
      const stack = [];
      const isNearWhite = (p) => {
        const i = p * 4;
        return data[i + 3] > 240 && data[i] > 240 && data[i + 1] > 240 && data[i + 2] > 240;
      };
      const push = (p) => {
        if (!visited[p] && isNearWhite(p)) {
          visited[p] = 1;
          stack.push(p);
        }
      };
      for (let x = 0; x < scanW; x++) {
        push(x);
        push((scanH - 1) * scanW + x);
      }
      for (let y = 0; y < scanH; y++) {
        push(y * scanW);
        push(y * scanW + scanW - 1);
      }
      while (stack.length) {
        const p = stack.pop();
        data[p * 4 + 3] = 0;
        const x = p % scanW;
        const y = (p - x) / scanW;
        if (x > 0) push(p - 1);
        if (x < scanW - 1) push(p + 1);
        if (y > 0) push(p - scanW);
        if (y < scanH - 1) push(p + scanW);
      }
      sctx.putImageData(scanData, 0, 0);
      let minX = scanW;
      let minY = scanH;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < scanH; y++) {
        const row = y * scanW * 4;
        for (let x = 0; x < scanW; x++) {
          if (data[row + x * 4 + 3] <= 8) continue;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      if (maxX < 0) throw new Error("empty");
      left = minX;
      top = minY;
      right = maxX;
      bottom = maxY;
    } catch (err) {
      if (err && err.message === "empty") throw err;
      /* 像素不可读时保留整图 */
    }
    const cropW = right - left + 1;
    const cropH = bottom - top + 1;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas");
    const scale = Math.min(size / cropW, size / cropH);
    const w = Math.max(1, Math.round(cropW * scale));
    const h = Math.max(1, Math.round(cropH * scale));
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(scan, left, top, cropW, cropH, Math.round((size - w) / 2), Math.round((size - h) / 2), w, h);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* 手动刷新图标：公共站点走 Worker 代理，内网/直连兜底用浏览器网络 */
function iconCandidateUrls(parsed) {
  const urls = [];
  const origin = `${parsed.protocol}//${parsed.host}`;
  for (const path of ["/favicon.ico", "/favicon.svg", "/apple-touch-icon.png"]) urls.push(`${origin}${path}`);
  if (!isPrivateHost(parsed.hostname) && !/^www\./i.test(parsed.hostname)) {
    urls.push(`https://www.${parsed.hostname}/favicon.ico`);
  }
  return urls;
}

function withIconCacheBust(url, stamp = Date.now()) {
  return `${url}${url.includes("?") ? "&" : "?"}r=${stamp}`;
}

function fetchWithTimeout(url, init = {}, timeoutMs = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  return fetch(url, { ...init, signal: ac.signal }).finally(() => clearTimeout(timer));
}

function imageCanLoad(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = url;
  });
}

async function blobToFaviconDataUrl(blob, contentType) {
  const type = (contentType || blob.type || "image/png").toLowerCase();
  if (!type.startsWith("image/") || !blob.size) return "";
  try {
    return await fileToFaviconDataUrl(new File([blob], "icon", { type }));
  } catch {
    return "";
  }
}

async function fetchDirectIcon(candidateUrl) {
  let res;
  try {
    res = await fetchWithTimeout(candidateUrl, { cache: "no-store" }, 4000);
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) return "";
    /* 跨域限制/协议限制：fetch 读不到时，<img> 仍可能显示（例如本地站点），仅保存 URL */
    return (await imageCanLoad(candidateUrl)) ? withIconCacheBust(candidateUrl) : "";
  }
  if (!res.ok) return "";
  const ct = (res.headers.get("Content-Type") || "").toLowerCase();
  if (!ct.startsWith("image/")) return "";
  try {
    return await blobToFaviconDataUrl(await res.blob(), ct);
  } catch {
    return "";
  }
}

async function fetchIconValue(row, { force = false, bust = false } = {}) {
  const raw = safeUrl(row.url);
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }
  if (!isPrivateHost(parsed.hostname)) {
    const page = encodeURIComponent(parsed.pathname + parsed.search);
    /* force=已有图标强制回源；bust=显式单站重试时绕过浏览器 404 缓存（仍复用 R2 缓存）。
       批量刷新不传 bust，保持稳定 URL 以命中浏览器缓存。 */
    const bustQuery = force || bust ? `&_=${Date.now()}` : "";
    const forceQuery = force ? `&refresh=1${bustQuery}` : bustQuery;
    try {
      const res = await fetchWithTimeout(
        `${CLOUD_SYNC.url}/api/favicon?domain=${encodeURIComponent(parsed.hostname)}&p=${page}&v=${FAVICON_PROXY_VERSION}${forceQuery}`,
        force ? { cache: "no-store" } : {},
        12000
      );
      if (res.ok) {
        const ct = (res.headers.get("Content-Type") || "").toLowerCase();
        if (ct.startsWith("image/")) {
          const dataUrl = await blobToFaviconDataUrl(await res.blob(), ct);
          if (dataUrl) return dataUrl;
        }
      }
    } catch { /* 代理失败继续直连兜底 */ }
  }
  for (const candidate of iconCandidateUrls(parsed)) {
    const value = await fetchDirectIcon(candidate);
    if (value) return value;
  }
  return "";
}

/* ---------- 行内编辑器（新增/编辑共用） ---------- */

function RowEditor({ initial, onSave, onCancel }) {
  const [title, setTitle] = useState(initial.title || "");
  const [url, setUrl] = useState(initial.url || "");
  const [err, setErr] = useState("");
  const urlRef = useRef(null);
  const save = () => {
    if (initial.children) {
      if (!title.trim()) { setErr("名称不能为空"); return; }
      onSave({ title: title.trim() });
      return;
    }
    const href = safeUrl(url);
    if (!href) { setErr("网址无效（示例 example.com）"); return; }
    onSave({ title: title.trim(), url: href });
  };
  return (
    <div className="ms-editor">
      <input
        className="ms-editor-input"
        autoFocus
        placeholder={initial.children ? "子分组名称" : "标题（留空自动取网页名）"}
        value={title}
        onChange={(e) => { setTitle(e.target.value); setErr(""); }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (initial.children ? save() : urlRef.current?.focus());
          if (e.key === "Escape") onCancel();
        }}
      />
      {!initial.children && (
        <input
          ref={urlRef}
          className="ms-editor-input mono"
          placeholder="网址 example.com"
          value={url}
          onChange={(e) => { setUrl(e.target.value); setErr(""); }}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") onCancel();
          }}
        />
      )}
      <div className="ms-editor-ops">
        <button type="button" className="ms-btn primary" onClick={save}>保存</button>
        <button type="button" className="ms-btn" onClick={onCancel}>取消</button>
        {err && <span className="ms-err">{err}</span>}
      </div>
    </div>
  );
}

/* ---------- 行 ⋯ 菜单 ---------- */

function RowMenu({ row, anchor, onClose, onEdit, onOpen, onPickIcon, onClearIcon, onRefetchIcon, onDelete }) {
  const [confirmDel, setConfirmDel] = useState(false);
  const hasChildren = !!row.children;
  return (
    <Popover anchor={anchor} onClose={onClose} minWidth={168}>
      <div className="ms-row-menu">
      <button type="button" onClick={() => { onEdit(); onClose(); }}>
        <EditIcon className="w-4 h-4" /> 编辑
      </button>
      {!hasChildren && (
        <button type="button" onClick={(e) => { onOpen(e); onClose(); }}>
          <OpenIcon className="w-4 h-4" /> 打开网址
        </button>
      )}
      {!hasChildren && (
        <button type="button" onClick={() => { onPickIcon(); onClose(); }}>
          <ImageIcon className="w-4 h-4" /> {row.favicon ? "更换图标" : "上传图标"}
        </button>
      )}
      {!hasChildren && row.favicon && (
        <button type="button" onClick={() => { onClearIcon(); onClose(); }}>
          <ResetIcon className="w-4 h-4" /> 清除图标
        </button>
      )}
      {!hasChildren && (
        <button type="button" onClick={() => { onRefetchIcon(); onClose(); }}>
          <RefetchIcon className="w-4 h-4" /> 重新抓取图标
        </button>
      )}
      {confirmDel && hasChildren ? (
        <button
          type="button"
          className="danger confirm"
          onClick={() => { onDelete(); onClose(); }}
        >
          <TrashIcon className="w-4 h-4" /> 确认删除（含 {row.children.length} 条内容）
        </button>
      ) : (
        <button
          type="button"
          className="danger"
          onClick={() => (hasChildren ? setConfirmDel(true) : onDelete())}
        >
          <TrashIcon className="w-4 h-4" /> 删除{hasChildren ? "…" : ""}
        </button>
      )}
      </div>
    </Popover>
  );
}

/* ---------- 主组件 ---------- */

export default function ManageSheet({ col, target, onClose, openInNewTab }) {
  const rootNode = col.data ? findNode(col.data, target.id)?.node : null;

  /* 当前所在节点：根分组 或 子分组 */
  const [currentId, setCurrentId] = useState(target.id);
  const node = findNode(col.data, currentId)?.node;
  const currentNode = node;

  const items = currentNode?.children || [];
  const currentBookmarks = collectBookmarkNodes(currentNode);
  const refreshableCount = currentBookmarks.filter((r) => !r.favicon || r.faviconSource === "fetch").length;

  const [q, setQ] = useState("");

  /* 菜单：列表与树/chips 相互独立（根层级下同一子分组同时出现在两侧，共用会串扰） */
  const [menu, setMenu] = useState(null); // 列表行 {id, anchor}
  const [treeMenu, setTreeMenu] = useState(null); // 树行 + 手机 chips {id, anchor}
  const closeMenus = () => { setMenu(null); setTreeMenu(null); };

  const [editingId, setEditingId] = useState(null); // "new"=新增 | 条目 id
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [treeRenamingId, setTreeRenamingId] = useState(null); // 树行/chips 行内重命名
  const [treeDraft, setTreeDraft] = useState("");
  const [headerEditing, setHeaderEditing] = useState(false); // 头部当前节点重命名
  const [headerDraft, setHeaderDraft] = useState("");
  const [subAdding, setSubAdding] = useState(false);
  const [subDraft, setSubDraft] = useState("");
  const [confirmRootDel, setConfirmRootDel] = useState(false);
  const [hint, setHint] = useState("");
  const [browsing, setBrowsing] = useState(null); // 更深层文件夹的浏览浮层
  /* 批量选择与移动 */
  const [selected, setSelected] = useState([]);
  const [moveMenu, setMoveMenu] = useState(null); // {anchor}
  const [groupRefreshing, setGroupRefreshing] = useState(false);
  const iconBusyRef = useRef(new Set());
  const toggleSelect = (id) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const subfolders = (rootNode?.children || []).filter((c) => c.children);

  /* 批量移动的目标清单：账号内所有分组与子分组（排除当前所在分组），支持跨顶层分组移动 */
  const moveTargets = useMemo(() => {
    const list = [];
    for (const f of col.data?.folders || []) {
      list.push({ id: f.id, title: f.title || "未命名" });
      for (const c of f.children || []) {
        if (c.children) list.push({ id: c.id, title: `${f.title || "未命名"} / ${c.title || "子分组"}` });
      }
    }
    return list.filter((t) => t.id !== currentId);
  }, [col.data, currentId]);
  /* 切换视图时清空选择 */
  useEffect(() => { setSelected([]); }, [currentId, items]);
  const atRoot = currentId === target.id;

  /* Esc：先退编辑/菜单/批量，再关面板 */
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      if (editingId || menu || treeMenu || treeRenamingId || headerEditing) {
        setEditingId(null); setMenu(null); setTreeMenu(null); setTreeRenamingId(null); setHeaderEditing(false);
        return;
      }
      if (batchOpen) { setBatchOpen(false); return; }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingId, menu, treeMenu, treeRenamingId, headerEditing, batchOpen, onClose]);

  /* 展示列表：过滤 */
  const displayItems = useMemo(() => {
    const kw = q.trim().toLowerCase();
    if (!kw) return items;
    return items.filter(
      (it) =>
        (it.title || "").toLowerCase().includes(kw) ||
        (it.url || "").toLowerCase().includes(kw)
    );
  }, [items, q]);

  /* 展示子分组 */
  const displaySubs = subfolders;
  /* 行在完整列表中的位置（上移/下移按钮的边界判定用） */
  const idxById = useMemo(() => new Map(items.map((it, i) => [it.id, i])), [items]);

  /* ---------- 排序：行悬停显示上移/下移按钮（搜索过滤时暂停） ---------- */

  const searchLock = q.trim().length > 0;

  /* 列表行：在完整兄弟列表（书签+子分组混排）中与相邻项换位 */
  const moveItem = (id, dir) => {
    const from = idxById.get(id);
    const to = from + dir;
    if (from == null || to < 0 || to >= items.length) return;
    col.reorderNode(id, to);
  };

  /* 树行（子分组）：只在兄弟子分组间换位；换位结果锚定回完整兄弟列表
     （锚 = 换位后紧随其后的子分组，插到它前面，与卡片标签页顺序一致） */
  const moveSub = (id, dir) => {
    const subs = subfolders.map((s) => s.id);
    const i = subs.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= subs.length) return;
    const shortened = (rootNode?.children || []).filter((c) => c.id !== id);
    const to = shortened.findIndex((c) => c.id === subs[j]);
    if (to >= 0) col.reorderNode(id, to);
  };

  /* ---------- 增删改 ---------- */

  const applyPatch = (id, patch) => col.updateNode(id, patch);

  const saveNew = ({ title, url }) => {
    const fallback = url ? url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") : "";
    const item = { title: title || fallback, ...(url ? { url } : {}) };
    const id = col.addItem(currentId, item);
    setEditingId(null);
    if (!title && url) {
      setHint("已收录，正在获取网页标题…");
      fetchPageTitle(url).then((t) => {
        if (t) applyPatch(id, { title: t });
        setHint("");
      });
    }
  };

  const saveEdit = (id, original, { title, url }) => {
    if (original.children) {
      applyPatch(id, { title });
    } else {
      const patch = { title: title || url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""), url };
      if (original.url !== url && original.faviconSource === "fetch") {
        patch.favicon = "";
        patch.faviconSource = "";
      }
      applyPatch(id, patch);
    }
    setEditingId(null);
  };

  const openBookmark = (row, e) => {
    const u = safeUrl(row.url);
    if (!u) return;
    const forceNewTab = Boolean(e && (e.ctrlKey || e.metaKey || e.button === 1));
    openUrl(u, { newTab: openInNewTab || forceNewTab });
  };

  const pickIcon = (row) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        const dataUrl = await fileToFaviconDataUrl(file);
        applyPatch(row.id, { favicon: dataUrl, faviconSource: "manual" });
        setHint("图标已更新");
        setTimeout(() => setHint(""), 3000);
      } catch {
        setHint("图标读取失败，请换一张图片（支持 PNG/JPG/WebP/SVG/ICO，≤5MB）");
        setTimeout(() => setHint(""), 5000);
      }
    };
    input.click();
  };

  const clearIcon = (row) => {
    applyPatch(row.id, { favicon: "", faviconSource: "" });
    setHint("已清除图标");
    setTimeout(() => setHint(""), 3000);
  };

  const saveFetchedIcon = async (row, opts) => {
    if (iconBusyRef.current.has(row.id)) return false;
    iconBusyRef.current.add(row.id);
    try {
      const value = await fetchIconValue(row, opts);
      if (!value) return false;
      if (value === row.favicon && row.faviconSource === "fetch") return true;
      applyPatch(row.id, { favicon: value, faviconSource: "fetch" });
      return true;
    } catch {
      return false;
    } finally {
      iconBusyRef.current.delete(row.id);
    }
  };

  const refetchIcon = async (row) => {
    if (iconBusyRef.current.has(row.id)) return;
    setHint("正在重新抓取图标…");
    /* 单站对已有图标强制回源；没有图标时绕过浏览器 404 缓存但仍复用 Worker/R2 缓存 */
    const ok = await saveFetchedIcon(row, { force: Boolean(row.favicon), bust: true });
    setHint(ok ? "已重新抓取图标" : "没有抓到可用图标，可换一个网站或手动上传");
    setTimeout(() => setHint(""), 4000);
  };

  const refreshGroupIcons = async () => {
    if (groupRefreshing) return;
    const targets = currentBookmarks.filter(
      (r) => (!r.favicon || r.faviconSource === "fetch") && !iconBusyRef.current.has(r.id)
    );
    if (!targets.length) {
      setHint("本组没有需要刷新的图标");
      setTimeout(() => setHint(""), 3000);
      return;
    }
    setGroupRefreshing(true);
    const queue = targets.slice();
    const total = queue.length;
    let done = 0;
    let ok = 0;
    setHint(`正在刷新图标 0/${total}…`);
    const worker = async () => {
      for (;;) {
        const row = queue.shift();
        if (!row) return;
        const success = await saveFetchedIcon(row);
        if (success) ok++;
        done++;
        setHint(`正在刷新图标 ${done}/${total}…`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, total) }, worker));
    setGroupRefreshing(false);
    const manual = currentBookmarks.filter((r) => r.favicon && r.faviconSource !== "fetch").length;
    setHint(`已刷新 ${ok}/${total} 个图标${manual ? `，保留 ${manual} 个手动图标` : ""}`);
    setTimeout(() => setHint(""), 5000);
  };

  const deleteRow = (row) => {
    col.removeNode(row.id);
    if (row.children && currentId === row.id) setCurrentId(target.id); // 删除的是当前所在子分组：回根
    if (editingId === row.id) setEditingId(null);
  };

  const submitBatch = () => {
    const parsed = parseBatch(batchText);
    if (!parsed.length) return;
    const ids = col.addItems(currentId, parsed);
    const pending = parsed.filter((it) => !it.title).length;
    setBatchText("");
    setBatchOpen(false);
    if (pending) {
      setHint(`已收录 ${parsed.length} 条，正在为 ${pending} 条获取标题…`);
      fillTitles(parsed, ids, applyPatch);
      setTimeout(() => setHint(""), 6000);
    }
  };

  const submitSub = () => {
    if (!subDraft.trim()) return;
    // 子分组仅一级：无论当前在根还是子分组视图，都创建为根分组下的同级子分组
    col.addFolder(target.id, subDraft.trim());
    setSubDraft("");
    setSubAdding(false);
  };

  const commitHeaderRename = () => {
    setHeaderEditing((prev) => {
      if (prev && headerDraft.trim() && headerDraft.trim() !== (currentNode?.title || "")) {
        col.renameNode(currentId, headerDraft.trim());
      }
      return false;
    });
  };

  /* ---------- 渲染 ---------- */

  const renderRow = (row) => {
    const isFolder = !!row.children;
    const editing = editingId === row.id;
    if (editing) {
      return (
        <div key={row.id} className="ms-row editing">
          <RowEditor
            initial={row}
            onSave={(draft) => saveEdit(row.id, row, draft)}
            onCancel={() => setEditingId(null)}
          />
        </div>
      );
    }
    const menuOpen = menu?.id === row.id;
    const rowIdx = idxById.get(row.id);
    return (
      <div
        key={row.id}
        data-id={row.id}
        className={`ms-row${selected.includes(row.id) ? " selected" : ""}`}
        onClick={() => {
          if (selected.length > 0) { toggleSelect(row.id); return; } // 选中模式：点行切换选中，避免误触编辑
          if (isFolder) {
            if (atRoot) { setQ(""); setCurrentId(row.id); } // 根下的文件夹 = 子分组：树内导航
            else setBrowsing(row.id); // 更深层级交由文件夹浏览浮层
          } else {
            setEditingId(row.id);
          }
        }}
      >
        <input
          type="checkbox"
          className="ms-row-check"
          title="选中以便批量移动"
          checked={selected.includes(row.id)}
          onClick={(e) => e.stopPropagation()}
          onChange={() => toggleSelect(row.id)}
        />
        <span className={`ms-row-move${searchLock ? " disabled" : ""}`}>
          <button
            type="button"
            title="上移"
            disabled={searchLock || rowIdx <= 0}
            onClick={(e) => { e.stopPropagation(); moveItem(row.id, -1); }}
          >
            <UpIcon className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            title="下移"
            disabled={searchLock || rowIdx >= items.length - 1}
            onClick={(e) => { e.stopPropagation(); moveItem(row.id, 1); }}
          >
            <DownIcon className="w-3.5 h-3.5" />
          </button>
        </span>
        <div className="ms-row-main">
          <span className="ms-row-title">
            {isFolder && <FolderIcon className="ms-row-folder-ico" />}
            {row.title || row.url || "未命名"}
          </span>
          {!isFolder && row.url && <span className="ms-row-sub">{row.url}</span>}
        </div>
        {!isFolder && row.url && (
          <button
            type="button"
            className="ms-row-open ms-row-refresh"
            title="刷新图标"
            onClick={(e) => {
              e.stopPropagation();
              refetchIcon(row);
            }}
          >
            <RefetchIcon className="w-4 h-4" />
          </button>
        )}
        {!isFolder && (
          <button
            type="button"
            className="ms-row-open"
            title="打开网址"
            onClick={(e) => {
              e.stopPropagation();
              openBookmark(row, e);
            }}
          >
            <OpenIcon className="w-4 h-4" />
          </button>
        )}
        <div className="ms-row-menu-anchor">
          <button
            type="button"
            className="ms-row-more"
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              setMenu(menuOpen ? null : { id: row.id, anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
            }}
          >
            <MoreIcon className="w-4 h-4" />
          </button>
          {menu?.id === row.id && (
            <RowMenu
              row={row}
              anchor={menu.anchor}
              onClose={closeMenus}
              onEdit={() => setEditingId(row.id)}
              onOpen={(e) => openBookmark(row, e)}
              onPickIcon={() => pickIcon(row)}
              onClearIcon={() => clearIcon(row)}
              onRefetchIcon={() => refetchIcon(row)}
              onDelete={() => deleteRow(row)}
            />
          )}
        </div>
      </div>
    );
  };

  /* 树行（子分组）：拖拽把手 + 行内重命名 + ⋯ 菜单 */
  const renderTreeSub = (s) => {
    const renaming = treeRenamingId === s.id;
    if (renaming) {
      return (
        <div key={s.id} className="ms-tree-row sub renaming">
          <input
            className="ms-tree-rename"
            autoFocus
            value={treeDraft}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setTreeDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && treeDraft.trim()) { col.renameNode(s.id, treeDraft.trim()); setTreeRenamingId(null); }
              if (e.key === "Escape") setTreeRenamingId(null);
            }}
            onBlur={() => { if (treeDraft.trim() && treeRenamingId === s.id) col.renameNode(s.id, treeDraft.trim()); setTreeRenamingId(null); }}
          />
        </div>
      );
    }
    const subIdx = subfolders.indexOf(s);
    return (
      <div
        key={s.id}
        className={`ms-tree-row sub${currentId === s.id ? " active" : ""}`}
        onClick={() => { setQ(""); setCurrentId(s.id); }}
      >
        <span className="ms-row-move">
          <button
            type="button"
            title="上移"
            disabled={subIdx <= 0}
            onClick={(e) => { e.stopPropagation(); moveSub(s.id, -1); }}
          >
            <UpIcon className="w-3 h-3" />
          </button>
          <button
            type="button"
            title="下移"
            disabled={subIdx >= subfolders.length - 1}
            onClick={(e) => { e.stopPropagation(); moveSub(s.id, 1); }}
          >
            <DownIcon className="w-3 h-3" />
          </button>
        </span>
        <span className="ms-tree-name">{s.title || "未命名"}</span>
        <span className="ms-tree-count">{s.children.length}</span>
        <button
          type="button"
          className="ms-tree-more"
          title="子分组操作"
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            setTreeMenu(treeMenu?.id === s.id ? null : { id: s.id, anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
          }}
        >
          <MoreIcon className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  };

  /* 手机端顶部 chips（桌面隐藏；菜单状态与树共用，与列表独立） */
  const chips = (
    <div className="ms-chips">
      <div
        className={`ms-chip${atRoot ? " active" : ""}`}
        onClick={() => { setQ(""); setCurrentId(target.id); }}
      >
        <span className="ms-chip-name">{rootNode?.title || "分组"}</span>
      </div>
      {displaySubs.map((s) => (
        <div
          key={s.id}
          className={`ms-chip${currentId === s.id ? " active" : ""}`}
          onClick={() => { setQ(""); setCurrentId(s.id); }}
        >
          <span className="ms-chip-name">{s.title || "未命名"}</span>
          {currentId === s.id && (
            <span
              className="ms-chip-more"
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                setTreeMenu(treeMenu?.id === s.id ? null : { id: s.id, anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
              }}
            >
              <MoreIcon className="w-3.5 h-3.5" />
            </span>
          )}
        </div>
      ))}
      <button type="button" className="ms-chip add" onClick={() => { setSubAdding(true); setSubDraft(""); }}>
        <AddIcon className="w-4 h-4" />
      </button>
      {subAdding && (
        <input
          className="ms-chip-input"
          autoFocus
          placeholder="子分组名称"
          value={subDraft}
          onChange={(e) => setSubDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submitSub();
            if (e.key === "Escape") { setSubAdding(false); setSubDraft(""); }
          }}
          onBlur={submitSub}
        />
      )}
    </div>
  );

  const treeMenuItemNode = treeMenu ? findNode(col.data, treeMenu.id)?.node : null;
  return (
    <div className="bf-overlay ms-overlay" onClick={onClose}>
      <div className="ms-panel" onClick={(e) => e.stopPropagation()}>
        {/* 子分组 ⋯ 菜单（树行与手机 chips 共用一份，portal 渲染避免重复浮层） */}
        {treeMenuItemNode && (
          <RowMenu
            row={treeMenuItemNode}
            anchor={treeMenu.anchor}
            onClose={closeMenus}
            onEdit={() => { setTreeRenamingId(treeMenuItemNode.id); setTreeDraft(treeMenuItemNode.title || ""); }}
            onOpen={() => {}}
            onDelete={() => { col.removeNode(treeMenuItemNode.id); if (currentId === treeMenuItemNode.id) setCurrentId(target.id); }}
          />
        )}
        {/* 头部：当前节点名 + 重命名 + 关闭 */}
        <div className="ms-header">
          {headerEditing ? (
            <input
              className="ms-rename"
              autoFocus
              value={headerDraft}
              onChange={(e) => setHeaderDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitHeaderRename();
                if (e.key === "Escape") setHeaderEditing(false);
              }}
              onBlur={commitHeaderRename}
            />
          ) : (
            <h3 className="ms-title">
              {currentNode?.title || "未命名"}
              <button
                type="button"
                className="ms-title-edit"
                title="重命名"
                onClick={() => { setHeaderEditing(true); setHeaderDraft(currentNode?.title || ""); }}
              >
                <EditIcon className="w-4 h-4" />
              </button>
            </h3>
          )}
          <button type="button" className="ms-close" onClick={onClose} title="关闭 (Esc)">
            <CloseIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="ms-body">
          {/* 左侧分组树（桌面；手机用顶部 chips） */}
          <div className="ms-side">
              <div
                className={`ms-tree-row${atRoot ? " active" : ""}`}
                onClick={() => { setQ(""); setCurrentId(target.id); }}
              >
                <FolderIcon className="w-4 h-4" />
                <span className="ms-tree-name">{rootNode?.title || "全部"}</span>
                <span className="ms-tree-count">{(rootNode?.children || []).length}</span>
              </div>
              {displaySubs.map(renderTreeSub)}
              <button type="button" className="ms-tree-add" onClick={() => { setSubAdding(true); setSubDraft(""); }}>
                <AddIcon className="w-4 h-4" /> 新建子分组
              </button>
              {subAdding && (
                <input
                  className="ms-tree-rename"
                  autoFocus
                  placeholder="子分组名称，回车创建（分组顶层）"
                  value={subDraft}
                  onChange={(e) => setSubDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitSub();
                    if (e.key === "Escape") { setSubAdding(false); setSubDraft(""); }
                  }}
                  onBlur={submitSub}
                />
              )}
            </div>

          {/* 右侧主区 */}
          <div className="ms-main">
            {/* 手机 chips */}
            {chips}

            {/* 工具栏 */}
            <div className="ms-toolbar">
              <div className="ms-search">
                <SearchIcon className="w-4 h-4" />
                <input
                  placeholder="搜索当前列表…"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setQ("")}
                />
                {q && (
                  <button type="button" className="ms-search-clear" onClick={() => setQ("")}>✕</button>
                )}
              </div>
              <button
                type="button"
                className="ms-btn"
                disabled={groupRefreshing || refreshableCount === 0}
                title="刷新本组缺图标或自动抓取的图标（优先使用 Worker 缓存；手动上传的图标会保留）"
                onClick={refreshGroupIcons}
              >
                <RefetchIcon className="w-4 h-4" /> {groupRefreshing ? "刷新中…" : "刷新本组图标"}
              </button>
              <button
                type="button"
                className="ms-btn primary"
                onClick={() => { setEditingId("new"); setBatchOpen(false); }}
              >
                ＋ 添加网站
              </button>
              <button
                type="button"
                className={`ms-btn${batchOpen ? " active" : ""}`}
                onClick={() => { setBatchOpen((o) => !o); setEditingId(null); }}
              >
                批量添加
              </button>
            </div>

            {/* 批量录入层 */}
            {batchOpen && (
              <div className="ms-batch">
                <textarea
                  className="ms-batch-textarea"
                  placeholder={"一行一条，回车分隔：\nGitHub  github.com\n哔哩哔哩 bilibili.com\n[知乎](zhihu.com)\n（标题可省略，自动取网页名）"}
                  value={batchText}
                  onChange={(e) => setBatchText(e.target.value)}
                  rows={5}
                />
                <div className="ms-batch-ops">
                  <span className="ms-batch-count">
                    {batchText.trim() ? `已识别 ${parseBatch(batchText).length} 条` : "支持「标题 网址」/ 纯网址 / [标题](网址)"}
                  </span>
                  <button type="button" className="ms-btn" onClick={() => setBatchOpen(false)}>取消</button>
                  <button
                    type="button"
                    className="ms-btn primary"
                    disabled={!parseBatch(batchText).length}
                    onClick={submitBatch}
                  >
                    收录 {parseBatch(batchText).length || ""} 条
                  </button>
                </div>
              </div>
            )}

            {hint && <div className="ms-hint">{hint}</div>}

            {/* 批量移动条（选中 ≥1 条时出现） */}
            {selected.length > 0 && !batchOpen && (
              <div className="ms-movebar">
                <span>已选 {selected.length} 条</span>
                <button type="button" className="ms-btn" onClick={() => setSelected(displayItems.map((r) => r.id))}>全选</button>
                <div className="ms-row-menu-anchor">
                  <button
                    type="button"
                    className="ms-btn primary"
                    disabled={!moveTargets.length}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setMoveMenu({ anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
                    }}
                  >
                    移动到…
                  </button>
                  {moveMenu && (
                    <Popover anchor={moveMenu.anchor} onClose={() => setMoveMenu(null)} minWidth={220}>
                      <div className="ms-row-menu wide">
                        {moveTargets.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => {
                              col.moveNodesTo(selected, t.id);
                              setSelected([]);
                              setMoveMenu(null);
                              setHint(`✓ 已移动 ${selected.length} 条到「${t.title}」`);
                              setTimeout(() => setHint(""), 4000);
                            }}
                          >
                            <FolderIcon className="w-4 h-4" /> {t.title}
                          </button>
                        ))}
                        {!moveTargets.length && <div className="settings-snap-empty">没有可选目标</div>}
                      </div>
                    </Popover>
                  )}
                </div>
                <button type="button" className="ms-btn" onClick={() => setSelected([])}>取消选择</button>
              </div>
            )}

            {/* 列表 */}
            <div className="ms-list">
              {editingId === "new" && (
                <div className="ms-row editing">
                  <RowEditor initial={{}} onSave={saveNew} onCancel={() => setEditingId(null)} />
                </div>
              )}
              {displayItems.map((row) => renderRow(row))}
              {displayItems.length === 0 && editingId !== "new" && (
                <div className="ms-empty">
                  {q.trim() ? "没有匹配的结果" : H_INTRO}
                </div>
              )}
            </div>

            {/* 根分组删除（两次确认；仅根层级显示） */}
            {atRoot && (
              <div className="ms-footer">
                {confirmRootDel ? (
                  <button
                    type="button"
                    id="ms-del-folder-confirm"
                    className="ms-del-folder confirming"
                    onClick={() => { col.removeNode(target.id); onClose(); }}
                  >
                    再点一次，确认删除整个分组
                  </button>
                ) : (
                  <button type="button" className="ms-del-folder" onClick={() => setConfirmRootDel(true)}>
                    删除这个分组
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 更深层文件夹浏览（子分组内的子文件夹） */}
        {browsing && <FolderBrowser folderId={browsing} data={col.data} onClose={() => setBrowsing(null)} openInNewTab={openInNewTab} />}
      </div>
    </div>
  );
}
