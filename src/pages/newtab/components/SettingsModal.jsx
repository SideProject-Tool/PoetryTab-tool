import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import {
  IoCloudUploadOutline as UploadIcon,
  IoCloudDownloadOutline as DownloadIcon,
  IoCloudOutline as CloudIcon,
  IoGlobeOutline as GlobeIcon,
  IoLogOutOutline as LogoutIcon,
  IoDownloadOutline as FileDownloadIcon,
  IoBookmarksOutline as BookmarksIcon,
  IoArrowUndoOutline as UndoIcon,
  IoCloseOutline as CloseIcon,
} from "react-icons/io5";
import {
  SEARCH_ENGINES,
  ICON_SIZE_OPTIONS,
  BACKGROUND_IMAGES,
  POEM_FONT_SIZE_DEFAULT,
  POEM_FONT_SIZE_MIN,
  POEM_FONT_SIZE_MAX,
  defaultPoemColor,
} from "../services/constants";
import { cachedBackgroundUrl, customBackgroundUrl } from "../services/background";
import { openUrl, getBrowserBookmarks, IS_EXT } from "../../../platform";
import { parseNetscapeHtml } from "../services/bookmarks";
import PoemLibManager from "./PoemLibManager";

const ENGINE_KEYS = Object.keys(SEARCH_ENGINES);
const CATS = [
  { key: "a", name: "动画" },
  { key: "b", name: "漫画" },
  { key: "c", name: "游戏" },
  { key: "d", name: "文学" },
  { key: "e", name: "原创" },
  { key: "f", name: "网络" },
  { key: "g", name: "其他" },
  { key: "h", name: "影视" },
  { key: "i", name: "诗词" },
  { key: "j", name: "网易云" },
  { key: "k", name: "哲学" },
  { key: "l", name: "抖机灵" },
];
const TABS = [
  { key: "look", label: "外观" },
  { key: "sync", label: "云同步" },
  { key: "data", label: "导入与备份" },
  { key: "lib", label: "词库管理" },
];
const POEM_SPACE_PRESETS = [240, 360, 480];
const COL_OPTIONS = ["auto", 2, 3, 4, 5];
/** 页面底色预设：浅色主题用浅色系，深色主题用深色系（两套独立配色） */
const BG_PRESETS_LIGHT = [
  { hex: "#F0F7FF", name: "浅天蓝" },
  { hex: "#EFF8FF", name: "淡青蓝" },
  { hex: "#F0FDFA", name: "浅薄荷青" },
  { hex: "#F5FFF7", name: "浅嫩草绿" },
  { hex: "#FDF4FF", name: "浅粉紫" },
  { hex: "#F5F0FF", name: "淡紫罗兰" },
  { hex: "#FFF7ED", name: "浅暖橙米" },
  { hex: "#FFF1F2", name: "浅珊瑚粉" },
  { hex: "#ECFDF5", name: "浅翡翠灰绿" },
  { hex: "#F0F9FF", name: "浅冰蓝" },
  { hex: "#F6FEF9", name: "浅青绿" },
  { hex: "#FFF7F0", name: "浅桃米色" },
  { hex: "#F8FAFF", name: "淡蓝灰" },
  { hex: "#F7FAFC", name: "带极淡青调的浅灰" },
];
const BG_PRESETS_DARK = [
  { hex: "#1B1E28", name: "静夜蓝" },
  { hex: "#16181D", name: "石墨黑" },
  { hex: "#1C2230", name: "深海蓝" },
  { hex: "#221C2B", name: "暗夜紫" },
  { hex: "#1E2A24", name: "墨松绿" },
  { hex: "#2A2226", name: "深棕咖" },
  { hex: "#2B2024", name: "暗酒红" },
  { hex: "#1F2430", name: "午夜蓝灰" },
];
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const bgThumb = (url) => url.replace("w=1920", "w=480").replace("q=80", "q=60");

/** 设置项块：小标签 + 控件直显（无展开态） */
function Block({ label, hint, children }) {
  return (
    <div className="settings-block">
      <div className="settings-block-label">
        <span>{label}</span>
        {hint && <span className="settings-block-hint">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/** 通用选择 chip */
function Chip({ on, onClick, children, title, disabled, style }) {
  return (
    <button
      type="button"
      className={`settings-pill${on ? " on" : ""}${disabled ? " disabled" : ""}`}
      onClick={onClick}
      title={title}
      disabled={disabled}
      style={style}
    >
      {children}
    </button>
  );
}

/**
 * 设置弹窗主体（由 SettingsPanel 点击齿轮后按需懒加载；本文件不进主包）：
 * 外观（主题/搜索引擎/看板列数/诗词区留白/展示类别/页面底色/卡片显隐）
 * 云同步（主数据手动上传/下载） / 导入与备份 / 词库管理。
 */
export default function SettingsModal({ col, onClose, initialTab = "look" }) {
  const [tab, setTab] = useState(initialTab);
  const [uidDraft, setUidDraft] = useState(null);
  const [msg, setMsg] = useState("");
  const [poemDraft, setPoemDraft] = useState(null);
  const [bgHexDraft, setBgHexDraft] = useState(null);
  const [bgUploading, setBgUploading] = useState(false);
  const [bgMsg, setBgMsg] = useState("");
  const [bgError, setBgError] = useState(false);
  const [customBgUrl, setCustomBgUrl] = useState("");
  const [bgThumbs, setBgThumbs] = useState({});
  const htmlInputRef = useRef(null);
  const jsonInputRef = useRef(null);
  const bgInputRef = useRef(null);

  const settings = {
    theme: "sync",
    engine: "baidu",
    cats: ["i"],
    cols: "auto",
    iconSize: "medium",
    hiddenCards: [],
    poemSpace: 0,
    poemFontSize: POEM_FONT_SIZE_DEFAULT,
    poemColor: "",
    pageBgLight: "",
    pageBgDark: "",
    bgImage: "",
    bgImageVersion: "",
    openMode: "current",
    ...(col.data?.settings || {}),
  };
  const hiddenCards = Array.isArray(settings.hiddenCards) ? settings.hiddenCards : [];
  const poemSpace = Math.max(0, Math.round(Number(settings.poemSpace) || 0));
  const poemFontSize = Math.min(
    POEM_FONT_SIZE_MAX,
    Math.max(POEM_FONT_SIZE_MIN, Math.round(Number(settings.poemFontSize) || POEM_FONT_SIZE_DEFAULT))
  );
  const poemColor = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(settings.poemColor || "")
    ? settings.poemColor
    : defaultPoemColor(settings.theme);
  const colsSetting = settings.cols === "auto" || Number(settings.cols) >= 2 ? settings.cols : "auto";
  const iconSize = ICON_SIZE_OPTIONS.some((o) => o.value === settings.iconSize) ? settings.iconSize : "medium";
  const openMode = settings.openMode === "newTab" ? "newTab" : "current";
  const pageBgLight = (settings.pageBgLight || "").trim();
  const pageBgDark = (settings.pageBgDark || "").trim();
  const bgImage = BACKGROUND_IMAGES.some((b) => b.url === settings.bgImage) ? settings.bgImage : "";
  const bgImageVersion = typeof settings.bgImageVersion === "string" ? settings.bgImageVersion.trim() : "";
  const hasCustomBg = Boolean(bgImageVersion);
  const isCustomBg = settings.bgImage === "custom" && hasCustomBg;
  /* 页面底色：按解析后主题取浅色/深色各自的配置；切换主题时对应底色为空则自动选中第一个 preset */
  const resolvedDark = settings.theme === "dark" || (settings.theme === "sync" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const activeBg = ((resolvedDark ? settings.pageBgDark : settings.pageBgLight) || "").trim();

  /* 卡片显隐候选清单（与看板 widgetDefs 的 id 规则一致） */
  const cards = useMemo(() => {
    const list = [];
    for (const f of col.data?.folders || []) list.push({ id: "f:" + f.id, title: f.title || "未命名分组" });
    for (const w of col.data?.iframeWidgets || []) list.push({ id: "w:" + w.id, title: w.title || "小部件" });
    for (const w of col.data?.todoWidgets || []) list.push({ id: "t:" + w.id, title: w.title || "待办清单" });
    for (const w of col.data?.historyWidgets || []) list.push({ id: "h:" + w.id, title: w.title || "浏览历史" });
    for (const w of col.data?.memoWidgets || []) list.push({ id: "m:" + w.id, title: "备忘录" });
    return list;
  }, [col.data]);

  const close = onClose;

  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  /* 自定义背景缩略图：优先读本机缓存，未命中才按需下载 */
  useEffect(() => {
    if (!hasCustomBg) {
      setCustomBgUrl("");
      return;
    }
    let cancelled = false;
    let objectUrl = "";
    (async () => {
      const url = await customBackgroundUrl({
        uid: col.uid,
        version: bgImageVersion,
        session: col.session,
      });
      if (cancelled) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      objectUrl = url;
      setCustomBgUrl(url);
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [hasCustomBg, bgImageVersion, col.uid, col.session]);

  /* 内置背景缩略图同样走 Cache Storage，打开设置时不会每次重新下载 */
  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    const objectUrls = [];
    (async () => {
      const entries = await Promise.all(
        BACKGROUND_IMAGES.map(async (bg) => {
          const url = await cachedBackgroundUrl(bgThumb(bg.url), ac.signal);
          if (url) objectUrls.push(url);
          return [bg.url, url];
        })
      );
      if (cancelled) {
        objectUrls.forEach((url) => URL.revokeObjectURL(url));
        return;
      }
      setBgThumbs(Object.fromEntries(entries));
    })();
    return () => {
      cancelled = true;
      ac.abort();
      objectUrls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  const handleBgFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    setBgUploading(true);
    setBgMsg("");
    setBgError(false);
    const r = await col.uploadBackground(file);
    setBgUploading(false);
    if (r.ok) {
      setBgMsg("已上传并缓存到本机；记得上传主数据以同步设置");
      setBgError(false);
    } else {
      setBgMsg(r.error || "背景上传失败");
      setBgError(true);
    }
  };

  const setTheme = (t) => col.setSettings({ theme: t });
  const setEngine = (k) => col.setSettings({ engine: k });
  const setCols = (v) => col.setSettings({ cols: v });
  const toggleCat = (key) => {
    const cats = [...settings.cats];
    const idx = cats.indexOf(key);
    if (idx >= 0) {
      if (cats.length <= 1) return;
      cats.splice(idx, 1);
    } else cats.push(key);
    col.setSettings({ cats });
  };
  const toggleHiddenCard = (id) => {
    // 显隐修改只落本地缓存，随主数据一起等待手动上传
    col.setSettings({ hiddenCards: hiddenCards.includes(id) ? hiddenCards.filter((x) => x !== id) : [...hiddenCards, id] });
  };
  const commitPoemSpace = () => {
    setPoemDraft((draft) => {
      if (draft === null || draft === "") return null;
      const n = Math.round(Number(draft));
      col.setSettings({ poemSpace: Number.isFinite(n) ? Math.min(600, Math.max(0, n)) : 0 });
      return null;
    });
  };
  const commitBgHex = () => {
    setBgHexDraft((draft) => {
      if (draft === null || draft === "") return null;
      const v = draft.trim();
      if (HEX_RE.test(v)) col.setSettings(resolvedDark ? { pageBgDark: v } : { pageBgLight: v });
      return null;
    });
  };

  const handleUidKey = async (e) => {
    if (e.key !== "Enter") return;
    const v = e.currentTarget.value.trim();
    if (!v || v === col.uid) { setUidDraft(null); return; }
    if (!confirmLogoutIfDirty()) return;
    // 切换 ID：退出后到引导门以新 ID 登录；未上传的主数据/备忘录缓存按旧 uid 保留
    const r = await col.logout();
    if (!r.ok) { setMsg("✗ " + r.error); setUidDraft(null); return; }
    try { sessionStorage.setItem("gatePrefillUid", v); } catch {}
    setUidDraft(null);
    close();
  };

  /* 有本地未上传修改时退出登录前的确认（主数据/备忘录缓存按 uid 保留，但清除浏览器数据会丢） */
  const confirmLogoutIfDirty = () => {
    if (!col.dirty && !col.memoDirty) return true;
    return window.confirm("本机有未上传的修改，退出后仍保留在此浏览器缓存中（清除浏览器数据会丢失）。确定退出？");
  };

  const handlePull = useCallback(async () => {
    if (!col.uid) { setMsg("✗ 尚未登录"); return; }
    if (col.dirty && !window.confirm("本机有未上传的收藏/设置修改，从云端恢复将丢弃这些本地修改（不影响备忘录文本）。确定继续？")) {
      setMsg("已取消从云端恢复");
      return;
    }
    setMsg("正在从云端拉取…");
    const r = await col.reload(); // 用返回值判定成败，避免读到过期的 state 快照
    setMsg(r && r.ok ? "✓ 已从云端重新拉取" : "✗ " + ((r && r.error) || "拉取失败"));
  }, [col]);

  /* 上传到云端（唯一主数据 PUT 入口）：有未上传修改才上传；遇 409 由用户确认是否以本地覆盖 */
  const handlePush = useCallback(async () => {
    if (!col.uid) { setMsg("✗ 尚未登录"); return; }
    if (col.saveState === "saving") return;
    if (col.saveState === "conflict" && !window.confirm("云端有其他设备的更新。继续上传将用本地数据覆盖云端，确定继续？")) {
      setMsg("已取消上传；可改用「从云端恢复」以云端为准");
      return;
    }
    if (!col.dirty && col.saveState !== "conflict") {
      setMsg("没有需要上传的修改");
      return;
    }
    setMsg("正在上传…");
    let r = await col.saveNow(col.saveState === "conflict" ? { overwrite: true } : {});
    if (!r.ok && r.conflict) {
      if (window.confirm("云端有更新，继续将以本地数据覆盖云端，确定继续？")) {
        r = await col.saveNow({ overwrite: true });
      } else {
        setMsg("已取消上传；可改用「从云端恢复」以云端为准");
        return;
      }
    }
    setMsg(
      r.ok
        ? r.skipped
         ? "没有需要上传的修改"
          : r.pendingChanges
            ? "✓ 已上传；本机在上传期间又有新修改，请再次上传"
            : "✓ 已上传到云端"
        : "✗ " + (r.error || "上传失败")
    );
  }, [col]);

  /* 导入浏览器书签（扩展端 chrome.bookmarks 树；重复 URL 自动跳过） */
  const handleImportBrowser = async () => {
    setMsg("正在读取浏览器书签…");
    try {
      const tree = await getBrowserBookmarks();
      if (!tree) { setMsg("✗ 当前环境不支持读取浏览器书签"); return; }
      const r = await col.importBookmarks(tree);
      setMsg(
        r.ok
          ? `✓ 已导入 ${r.count} 条${r.skipped ? `，跳过 ${r.skipped} 条重复` : ""}（新分组追加在最后）；已保存到本地，点「上传到云端」后其他设备可见`
          : "✗ " + r.error
      );
    } catch (e) {
      setMsg("✗ 读取书签失败：" + (e && e.message ? e.message : "未知错误"));
    }
  };

  /* 导入书签 HTML 文件（Chrome/Firefox/Edge 导出格式） */
  const handleHtmlFile = async (file) => {
    if (!file) return;
    setMsg("正在解析书签文件…");
    try {
      const text = await file.text();
      const tree = parseNetscapeHtml(text);
      const r = await col.importBookmarks(tree);
      setMsg(r.ok ? `✓ 已从文件导入 ${r.count} 条${r.skipped ? `，跳过 ${r.skipped} 条重复` : ""}；已保存到本地，点「上传到云端」后其他设备可见` : "✗ " + r.error);
    } catch {
      setMsg("✗ 书签文件解析失败，请确认是浏览器导出的 HTML");
    }
  };

  /* 导出备份（JSON 下载） */
  const handleExport = () => {
    if (!col.data) { setMsg("✗ 暂无可导出的数据"); return; }
    const ids = new Set((col.data.memoWidgets || []).map((w) => w.id));
    const memoTexts = {};
    for (const [id, text] of Object.entries(col.memoTexts || {})) {
      if (ids.has(id)) memoTexts[id] = text;
    }
    const payload = { app: "poetry-tab", version: 2, exportedAt: new Date().toISOString(), data: col.data, memoTexts };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `poetry-tab-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setMsg("✓ 备份已下载");
  };

  /* 恢复备份（只恢复本地；主数据需手动再上传，备忘录文本会自动同步） */
  const handleJsonFile = async (file) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const imported = parsed && parsed.app === "poetry-tab" ? parsed.data : parsed;
      if (!imported || !Array.isArray(imported.folders)) { setMsg("✗ 不是有效的备份文件"); return; }
      if (!window.confirm("恢复备份将整份替换本地收藏/设置（不会自动上传云端）；旧备份未包含的备忘录会保留。确定继续？")) { setMsg(""); return; }
      const memoTexts = parsed && parsed.app === "poetry-tab" && parsed.memoTexts && typeof parsed.memoTexts === "object" && !Array.isArray(parsed.memoTexts)
        ? parsed.memoTexts
        : undefined;
      const r = await col.replaceAll(imported, memoTexts !== undefined ? { memoTexts } : {});
      setMsg(
        r.ok
          ? `✓ 已恢复到本地${memoTexts !== undefined ? "（备忘录文本将自动同步）" : ""}；点「上传到云端」后其他设备可见`
          : "✗ " + r.error
      );
    } catch {
      setMsg("✗ 备份文件解析失败");
    }
  };

  const saveLabel =
    col.saveState === "saving"
      ? "上传中…"
      : col.saveState === "error"
        ? "上传失败"
        : col.saveState === "conflict"
          ? "云端有更新"
          : col.dirty
            ? "有未上传修改"
            : col.savedAt
              ? `上次上传 ${new Date(col.savedAt).toLocaleTimeString()}`
              : "尚未上传";

  return (
    <div className="bf-overlay" onClick={close}>
      <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-modal-header">
          <h3 className="settings-modal-title">设置</h3>
          <button type="button" className="bf-close" onClick={close} title="关闭 (Esc)">
            <CloseIcon />
          </button>
        </div>
        <div className="settings-tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`settings-tab ${tab === t.key ? "active" : ""}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="settings-modal-body">
          {/* ===== 外观 ===== */}
          {tab === "look" && (
            <>
              <Block label="主题">
                <div className="settings-chips">
                  <Chip on={settings.theme === "sync"} onClick={() => setTheme("sync")}>跟随系统</Chip>
                  <Chip on={settings.theme === "light"} onClick={() => setTheme("light")}>浅色</Chip>
                  <Chip on={settings.theme === "dark"} onClick={() => setTheme("dark")}>深色</Chip>
                </div>
              </Block>

              <Block label="搜索引擎">
                <div className="settings-chips">
                  {ENGINE_KEYS.map((k) => (
                    <Chip key={k} on={settings.engine === k} onClick={() => setEngine(k)}>
                      {SEARCH_ENGINES[k].label}
                    </Chip>
                  ))}
                </div>
              </Block>

              <Block label="看板列数" hint="手机恒为单列">
                <div className="settings-chips">
                  {COL_OPTIONS.map((v) => (
                    <Chip key={String(v)} on={colsSetting === v} onClick={() => setCols(v)}>
                      {v === "auto" ? "自动" : `${v} 列`}
                    </Chip>
                  ))}
                </div>
              </Block>

              <Block label="图标大小" hint="书签/文件夹磁贴图标；卡片变窄时自动收窄">
                <div className="settings-chips">
                  {ICON_SIZE_OPTIONS.map((o) => (
                    <Chip key={o.value} on={iconSize === o.value} onClick={() => col.setSettings({ iconSize: o.value })}>
                      {o.label}
                    </Chip>
                  ))}
                </div>
              </Block>

              <Block label="打开网址" hint="默认方式；按住 Ctrl/Cmd 点击（或中键点击）始终新标签页打开">
                <div className="settings-chips">
                  <Chip on={openMode === "current"} onClick={() => col.setSettings({ openMode: "current" })}>
                    当前标签页
                  </Chip>
                  <Chip on={openMode === "newTab"} onClick={() => col.setSettings({ openMode: "newTab" })}>
                    新标签页
                  </Chip>
                </div>
              </Block>

              <Block label="诗词区留白" hint="加大后诗词居中，下方内容整体下移">
                <div className="settings-chips">
                  <Chip on={poemSpace === 0} onClick={() => { col.setSettings({ poemSpace: 0 }); setPoemDraft(null); }}>自动</Chip>
                  {POEM_SPACE_PRESETS.map((px) => (
                    <Chip key={px} on={poemSpace === px} onClick={() => { col.setSettings({ poemSpace: px }); setPoemDraft(null); }}>{px}</Chip>
                  ))}
                  <input
                    className="widget-h-input inline"
                    type="number"
                    min={0}
                    max={600}
                    step={10}
                    placeholder="自定义"
                    value={poemDraft ?? ""}
                    onChange={(e) => setPoemDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitPoemSpace();
                      if (e.key === "Escape") setPoemDraft(null);
                    }}
                    onBlur={commitPoemSpace}
                  />
                </div>
              </Block>

              <Block label="诗词字号" hint={`顶部诗词标题大小（${POEM_FONT_SIZE_MIN}–${POEM_FONT_SIZE_MAX}px，默认 ${POEM_FONT_SIZE_DEFAULT}px）`}>
                <div className="settings-range-row">
                  <input
                    className="settings-range"
                    type="range"
                    min={POEM_FONT_SIZE_MIN}
                    max={POEM_FONT_SIZE_MAX}
                    step={1}
                    value={poemFontSize}
                    aria-label="诗词标题字号"
                    onChange={(e) => col.setSettings({ poemFontSize: Number(e.target.value) })}
                  />
                  <span className="settings-range-value">{poemFontSize}px</span>
                  <button
                    type="button"
                    className="settings-range-reset"
                    disabled={poemFontSize === POEM_FONT_SIZE_DEFAULT}
                    onClick={() => col.setSettings({ poemFontSize: POEM_FONT_SIZE_DEFAULT })}
                  >
                    默认
                  </button>
                </div>
              </Block>

              <Block label="诗词颜色" hint="顶部诗词文字颜色；设置后不随主题自动变化">
                <div className="settings-poem-color">
                  <input
                    className="settings-poem-color-input"
                    type="color"
                    value={poemColor}
                    aria-label="诗词文字颜色"
                    onChange={(e) => col.setSettings({ poemColor: e.target.value })}
                  />
                  <span className="settings-poem-color-value">{poemColor.toUpperCase()}</span>
                </div>
              </Block>

              <Block label="展示类别" hint="至少保留一个">
                <div className="settings-chips">
                  {CATS.map((cat) => {
                    const isSelected = settings.cats.includes(cat.key);
                    const isDisabled = isSelected && settings.cats.length <= 1;
                    return (
                      <Chip
                        key={cat.key}
                        on={isSelected}
                        disabled={isDisabled}
                        title={isDisabled ? "请至少保留一个类别" : cat.name}
                        onClick={() => toggleCat(cat.key)}
                      >
                        {cat.name}
                      </Chip>
                    );
                  })}
                </div>
              </Block>

              <Block label="背景图片" hint="内置背景与自定义背景都缓存到本机；未变化不重复下载">
                <div className="settings-bg-grid">
                  <button
                    type="button"
                    className={`settings-bg-thumb none${!bgImage && !isCustomBg ? " on" : ""}`}
                    aria-pressed={!bgImage && !isCustomBg}
                    onClick={() => col.setSettings({ bgImage: "" })}
                  >
                    无图片
                  </button>
                  <button
                    type="button"
                    className={`settings-bg-thumb custom${isCustomBg ? " on" : ""}${hasCustomBg ? " has-image" : ""}`}
                    style={customBgUrl ? { backgroundImage: `url("${customBgUrl}")` } : undefined}
                    aria-label={hasCustomBg ? "使用自定义背景" : "上传本机图片"}
                    aria-pressed={isCustomBg}
                    title={hasCustomBg ? "使用上次上传的自定义背景" : "上传本机图片"}
                    onClick={() => {
                      if (hasCustomBg) col.setSettings({ bgImage: "custom" });
                      else bgInputRef.current?.click();
                    }}
                    disabled={bgUploading}
                  >
                    {hasCustomBg ? (
                      <span className="settings-bg-label">自定义</span>
                    ) : (
                      <span className="settings-bg-upload-placeholder">
                        <UploadIcon />
                        <span>上传</span>
                      </span>
                    )}
                  </button>
                  {BACKGROUND_IMAGES.map((bg) => {
                    const thumb = bgThumbs[bg.url] || (typeof caches === "undefined" ? bgThumb(bg.url) : "");
                    return (
                      <button
                        key={bg.url}
                        type="button"
                        className={`settings-bg-thumb${bgImage === bg.url ? " on" : ""}`}
                        style={thumb ? { backgroundImage: `url("${thumb}")` } : undefined}
                        aria-label={bg.label}
                        aria-pressed={bgImage === bg.url}
                        title={`${bg.label}（Unsplash）`}
                        onClick={() => col.setSettings({ bgImage: bg.url })}
                      >
                        <span className="settings-bg-label">{bg.label}</span>
                      </button>
                    );
                  })}
                </div>
                <input ref={bgInputRef} type="file" accept="image/*" hidden onChange={handleBgFile} />
                <div className="settings-bg-actions">
                  <button
                    type="button"
                    className="ms-btn"
                    onClick={() => bgInputRef.current?.click()}
                    disabled={bgUploading}
                  >
                    <UploadIcon /> {bgUploading ? "上传中…" : hasCustomBg ? "更换本机图片" : "上传本机图片"}
                  </button>
                  {bgMsg && <span className={`settings-bg-msg${bgError ? " error" : ""}`}>{bgMsg}</span>}
                </div>
              </Block>

              <Block label="页面底色" hint={`${resolvedDark ? "深色" : "浅色"}主题专属配色；无背景图片时显示，有图时作为兜底`}>
                <div className="settings-swatches">
                  {(resolvedDark ? BG_PRESETS_DARK : BG_PRESETS_LIGHT).map((p) => (
                    <button
                      key={p.hex}
                      type="button"
                      className={`settings-swatch${activeBg.toLowerCase() === p.hex.toLowerCase() ? " on" : ""}`}
                      style={{ background: p.hex }}
                      title={p.name + " " + p.hex}
                      onClick={() => col.setSettings(resolvedDark ? { pageBgDark: p.hex } : { pageBgLight: p.hex })}
                    />
                  ))}
                  <label className={`settings-swatch custom${activeBg && !((resolvedDark ? BG_PRESETS_DARK : BG_PRESETS_LIGHT).some((p) => p.hex.toLowerCase() === activeBg.toLowerCase())) ? " on" : ""}`} title="自定义颜色">
                    <input
                      type="color"
                      value={HEX_RE.test(activeBg) ? activeBg : resolvedDark ? "#1B1E28" : "#f5f0e8"}
                      onChange={(e) => col.setSettings(resolvedDark ? { pageBgDark: e.target.value } : { pageBgLight: e.target.value })}
                    />
                    <span className="settings-swatch-plus">＋</span>
                  </label>
                </div>
                <div className="settings-bg-custom">
                  <input
                    className="widget-h-input inline"
                    type="text"
                    placeholder="色号，如 #F0F7FF"
                    value={bgHexDraft ?? (HEX_RE.test(activeBg) ? activeBg : "")}
                    onChange={(e) => setBgHexDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitBgHex();
                      if (e.key === "Escape") setBgHexDraft(null);
                    }}
                    onBlur={commitBgHex}
                    spellCheck="false"
                  />
                  {activeBg && (
                    <button
                      type="button"
                      className="ms-btn"
                      onClick={() => col.setSettings(resolvedDark ? { pageBgDark: "" } : { pageBgLight: "" })}
                    >
                      恢复默认
                    </button>
                  )}
                </div>
              </Block>

              <Block label="卡片显隐" hint="点按切换显示/隐藏" >
                <div className="settings-chips">
                  {cards.map((c) => (
                    <Chip
                      key={c.id}
                      on={!hiddenCards.includes(c.id)}
                      title={hiddenCards.includes(c.id) ? "点击显示这张卡片" : "点击隐藏这张卡片"}
                      onClick={() => toggleHiddenCard(c.id)}
                    >
                      {c.title}
                    </Chip>
                  ))}
                  {cards.length === 0 && <span className="settings-block-hint">还没有卡片</span>}
                </div>
              </Block>
            </>
          )}

          {/* ===== 云同步 ===== */}
          {tab === "sync" && (
            <>
              {col.saveState === "conflict" && (
                <div className="settings-conflict-tip">
                  云端有其他设备的更新，且本地有未上传的修改。请选择：
                  「上传到云端」以本地覆盖云端（会先确认），或「从云端恢复」以云端为准。
                </div>
              )}

              <div className="settings-sync-field" title="同一 ID 在任何设备的扩展或网页登录，都是同一份收藏夹">
                <span className="settings-sync-label">
                  <CloudIcon className="w-4 h-4" />
                  <span>用户 ID</span>
                </span>
                <input
                  className="settings-sync-input"
                  type="text"
                  placeholder="当前 ID；输入新 ID 回车切换登录"
                  value={uidDraft !== null ? uidDraft : col.uid}
                  onChange={(e) => setUidDraft(e.target.value)}
                  onKeyDown={handleUidKey}
                  spellCheck="false"
                  autoComplete="off"
                />
              </div>

              <button
                className={`settings-row ${col.saveState === "saving" ? "opacity-60" : ""}`}
                onClick={handlePush}
                type="button"
                disabled={col.saveState === "saving"}
              >
                <span className="settings-row-icon">
                  <UploadIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">上传到云端</span>
                <span className="settings-row-value">{saveLabel}</span>
              </button>

              <button className="settings-row" onClick={handlePull} type="button">
                <span className="settings-row-icon">
                  <DownloadIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">从云端恢复</span>
                <span className="settings-row-value">重新拉取</span>
              </button>

              <button
                className="settings-row"
                onClick={() => openUrl("https://sync.pathmemos.com")}
                type="button"
                title="在浏览器中打开网页版"
              >
                <span className="settings-row-icon">
                  <GlobeIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">网页版</span>
                <span className="settings-row-value">打开 ↗</span>
              </button>

              <button
                className="settings-row"
                onClick={async () => {
                  if (!confirmLogoutIfDirty()) return;
                  const r = await col.logout();
                  if (r.ok) close();
                  else setMsg("✗ " + r.error);
                }}
                type="button"
                title="退出登录，返回引导页"
              >
                <span className="settings-row-icon">
                  <LogoutIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">退出登录</span>
                <span className="settings-row-value">退出</span>
              </button>

              <div className="settings-sync-hint">
                收藏、设置、卡片增删改只保存在本机：点「上传到云端」才上传，其他设备点「从云端恢复」才可见；备忘录文本自动同步。
              </div>
            </>
          )}

          {/* ===== 导入与备份 ===== */}
          {tab === "data" && (
            <>
              {IS_EXT && (
                <button className="settings-row" onClick={handleImportBrowser} type="button">
                  <span className="settings-row-icon">
                    <BookmarksIcon className="w-5 h-5" />
                  </span>
                  <span className="settings-row-label">导入浏览器书签</span>
                  <span className="settings-row-value">追加为新分组</span>
                </button>
              )}

              <button className="settings-row" onClick={() => htmlInputRef.current?.click()} type="button">
                <span className="settings-row-icon">
                  <BookmarksIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">导入书签文件</span>
                <span className="settings-row-value">HTML</span>
              </button>
              <input
                ref={htmlInputRef}
                type="file"
                accept=".html,.htm,text/html"
                hidden
                onChange={(e) => { handleHtmlFile(e.target.files?.[0]); e.target.value = ""; }}
              />

              <button className="settings-row" onClick={handleExport} type="button">
                <span className="settings-row-icon">
                  <FileDownloadIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">导出备份</span>
                <span className="settings-row-value">JSON 下载</span>
              </button>

              <button className="settings-row" onClick={() => jsonInputRef.current?.click()} type="button">
                <span className="settings-row-icon">
                  <UndoIcon className="w-5 h-5" />
                </span>
                <span className="settings-row-label">恢复备份</span>
                <span className="settings-row-value">整份替换</span>
              </button>
              <input
                ref={jsonInputRef}
                type="file"
                accept=".json,application/json"
                hidden
                onChange={(e) => { handleJsonFile(e.target.files?.[0]); e.target.value = ""; }}
              />
            </>
          )}

          {/* ===== 词库管理 ===== */}
          {tab === "lib" && <PoemLibManager col={col} />}
        </div>

        {msg && (
          <div className={`settings-sync-msg ${msg.startsWith("✗") ? "error" : ""}`}>{msg}</div>
        )}
      </div>
    </div>
  );
}
