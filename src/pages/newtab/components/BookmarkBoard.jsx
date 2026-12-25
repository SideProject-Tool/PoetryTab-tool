import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, Suspense, lazy } from "react";
import {
  IoAddOutline as AddIcon,
  IoCloseOutline as CloseIcon,
  IoFolderOutline as FolderIcon,
  IoGridOutline as GridIcon,
  IoCheckboxOutline as TodoIcon,
  IoTimeOutline as HistoryIcon,
  IoDocumentTextOutline as MemoIcon,
} from "react-icons/io5";
import { safeUrl, findNode } from "../services/collection";
import { ICON_SIZE_OPTIONS, MEMO_HEIGHT_DEFAULT, MEMO_HEIGHT_MIN, MEMO_HEIGHT_MAX } from "../services/constants";
import { IS_EXT } from "../../../platform";
import { colsForWidth, REF_SLOTS } from "../grid";
import { GAP, defaultCardH, normalizeLayout, migrateV1Layout, visibleColumns, columnsToLayout } from "./board/layoutEngine";
import { GroupWidget, IframeWidget, TodoWidget, HistoryWidget, MemoWidget } from "./board/widgets";
import GateScreen from "./board/GateScreen";

// 管理工作台 / 子分组浏览只在用户主动打开时才用到：按需懒加载，不占新标签页主包
const ManageSheet = lazy(() => import("./board/ManageSheet"));
const FolderBrowser = lazy(() => import("./board/FolderBrowser"));

function memoCardHeight(widget) {
  const n = Number(widget?.h);
  return Number.isFinite(n) ? Math.min(MEMO_HEIGHT_MAX, Math.max(MEMO_HEIGHT_MIN, Math.round(n))) : MEMO_HEIGHT_DEFAULT;
}

/*
 * 云端收藏看板（插件版与网页版共用这一个组件）—— v2 列式布局。
 * - 卡片按列排布、每列等宽（CSS 流式：无绝对定位、无逐卡高度测量，渲染/拖拽天然流畅）
 * - 列数：设置（2-5）或按宽度自适应；<640px 单列（拖拽停用，与移动端流式合一）
 * - 拖拽：自研指针拖拽（纯几何：悬停列 = x 区间、插入位 = 卡片中点比较），
 *   列内上下排序 + 跨列移动实时让位，松手一次回写云端 5 槽布局
 * - 兼容旧格式布局（显式坐标数组），加载时自动迁移为列式
 * - 登录门 / 管理面板 / 文件夹浏览在同目录 board/ 下；本文件只做列编排
 */

const DRAG_THRESHOLD = 6; // 按住标题栏移动超过该距离才进入拖拽（避免误伤点击）

/* ---------- 看板入口 ---------- */

export default function BookmarkBoard({ col }) {
  const { data, status, hasUid } = col;
  /* 回调 ref 持有容器元素：登录门/加载态与看板主渲染是不同 DOM 元素，元素替换时重挂观察器 */
  const [boardEl, setBoardEl] = useState(null);
  /* 只保留自动列数档位与 <640 单列标记：宽度在同一档内变化不触发看板重渲染 */
  const [layoutState, setLayoutState] = useState(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 1280;
    return { autoCols: colsForWidth(w), narrow: w < 640 };
  });
  const [manage, setManage] = useState(null); // {type:"folder",id}
  const [browsing, setBrowsing] = useState(null); // folderId
  const [fabOpen, setFabOpen] = useState(false);
  const [modal, setModal] = useState(null); // "group" | "widget" | "history"
  const [newGroup, setNewGroup] = useState("");
  const [wTitle, setWTitle] = useState("");
  const [wUrl, setWUrl] = useState("");
  const [hTitle, setHTitle] = useState("");

  useLayoutEffect(() => {
    if (!boardEl) return;
    const measure = (w) => {
      const next = { autoCols: colsForWidth(w), narrow: w < 640 };
      setLayoutState((prev) => (prev.autoCols === next.autoCols && prev.narrow === next.narrow ? prev : next));
    };
    const ro = new ResizeObserver((entries) => {
      for (const en of entries) measure(en.contentRect.width);
    });
    ro.observe(boardEl);
    measure(boardEl.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, [boardEl]);

  const folders = useMemo(() => (data ? data.folders || [] : []), [data]);
  const iframeWidgets = useMemo(() => (data ? data.iframeWidgets || [] : []), [data]);
  const todoWidgets = useMemo(() => (data ? data.todoWidgets || [] : []), [data]);
  const historyWidgets = useMemo(() => (data ? data.historyWidgets || [] : []), [data]);
  const memoWidgets = useMemo(() => (data ? data.memoWidgets || [] : []), [data]);

  /* 卡片显隐（云端 settings.hiddenCards） */
  const hiddenCards = useMemo(() => {
    const list = Array.isArray(data?.settings?.hiddenCards) ? data.settings.hiddenCards : [];
    return new Set(list.filter((x) => typeof x === "string"));
  }, [data?.settings?.hiddenCards]);
  const iconSize = ICON_SIZE_OPTIONS.some((o) => o.value === data?.settings?.iconSize)
    ? data.settings.iconSize
    : "medium";

  /* 网格内的卡片清单：各分组 + iframe 小部件 + 待办清单 + 浏览历史（按设置隐藏） */
  const widgetDefs = useMemo(() => {
    const list = [];
    for (const f of folders) {
      if (!hiddenCards.has("f:" + f.id)) list.push({ id: "f:" + f.id, kind: "folder", folder: f, title: f.title || "未命名" });
    }
    for (const w of iframeWidgets) {
      if (!hiddenCards.has("w:" + w.id)) list.push({ id: "w:" + w.id, kind: "iframe", widget: w, title: w.title || "小部件" });
    }
    for (const w of todoWidgets) {
      if (!hiddenCards.has("t:" + w.id)) list.push({ id: "t:" + w.id, kind: "todo", widget: w, title: w.title || "待办清单" });
    }
    for (const w of historyWidgets) {
      if (!hiddenCards.has("h:" + w.id)) list.push({ id: "h:" + w.id, kind: "history", widget: w, title: w.title || "浏览历史" });
    }
    for (const w of memoWidgets) {
      if (!hiddenCards.has("m:" + w.id)) list.push({ id: "m:" + w.id, kind: "memo", widget: w, title: "备忘录" });
    }
    return list;
  }, [folders, iframeWidgets, todoWidgets, historyWidgets, memoWidgets, hiddenCards]);
  const defMap = useMemo(() => new Map(widgetDefs.map((d) => [d.id, d])), [widgetDefs]);

  /* 列数：设置优先（2-5），否则按宽度自适应；手机（<640px）一律单列 */
  const colsSetting = Number(data?.settings?.cols);
  const colCount = layoutState.narrow ? 1 : colsSetting >= 2 && colsSetting <= 5 ? colsSetting : layoutState.autoCols;
  const dndEnabled = colCount > 1;
  const openInNewTab = data?.settings?.openMode === "newTab";

  /* 云端布局 → 5 槽（旧格式坐标自动迁移） */
  const layoutRaw = data?.layout;
  const slots = useMemo(() => {
    const known = new Set(widgetDefs.map((d) => d.id));
    if (Array.isArray(layoutRaw) && layoutRaw.length && layoutRaw[0] && typeof layoutRaw[0].i === "string") {
      return migrateV1Layout(layoutRaw, known);
    }
    return normalizeLayout(layoutRaw, known);
  }, [layoutRaw, widgetDefs]);

  /* 旧格式布局一次性迁移落库（按 5 列视图生成完整槽位） */
  const migratedRef = useRef(false);
  useEffect(() => {
    if (!data || !hasUid || migratedRef.current) return;
    if (Array.isArray(data.layout) && data.layout.length) {
      migratedRef.current = true;
      col.setLayout(columnsToLayout(visibleColumns(slots, REF_SLOTS)));
    }
  }, [data, hasUid, slots, col]);

  /* 拖拽：dropHint = {col, index}（实时让位），dragId = 正在拖的卡片 */
  const [dropHint, setDropHint] = useState(null);
  const [dragId, setDragId] = useState(null);
  const [dragW, setDragW] = useState(0);
  useEffect(() => { setDropHint(null); setDragId(null); }, [slots, colCount]);
  const baseCols = useMemo(() => visibleColumns(slots, colCount), [slots, colCount]);

  /* 悬停位 → 实时列（拖动卡搬到 hint 位置，其余卡自然让位） */
  const activeCols = useMemo(() => {
    if (!dropHint || !dragId) return baseCols;
    const cols = baseCols.map((c) => c.filter((id) => id !== dragId));
    const target = [...cols[dropHint.col]];
    target.splice(Math.min(dropHint.index, target.length), 0, dragId);
    cols[dropHint.col] = target;
    return cols;
  }, [baseCols, dropHint, dragId]);

  /* ---------- 自研指针拖拽（纯几何，无命中检测库） ---------- */
  const colsRef = useRef(null); // .board-cols 容器（几何基准）
  const ghostRef = useRef(null); // 跟手浮层（直接改样式，零重渲染）
  const dragRef = useRef(null); // {pending, id, def, startX, startY, grabDX, grabDY, cardW, raf, curX, curY}

  /* 磁贴（分组卡内的书签/子文件夹）跨分组拖拽：浮层直接操作 DOM，仅目标分组变化时重渲染 */
  const [tileDragActive, setTileDragActive] = useState(false);
  const [tileDrop, setTileDrop] = useState(null); // {cardId, folderId, index}
  const tileDragRef = useRef(null);
  const tileDropRef = useRef(null);
  const suppressClickRef = useRef(false); // 拖拽松手后抑制紧随其后的 click，避免误打开链接

  const cleanupTileDrag = useCallback(() => {
    const t = tileDragRef.current;
    if (!t) return;
    if (t.sourceEl) t.sourceEl.style.opacity = "";
    if (t.ghost && t.ghost.parentNode) t.ghost.parentNode.removeChild(t.ghost);
    if (t.pointerId != null && colsRef.current) {
      try { colsRef.current.releasePointerCapture(t.pointerId); } catch { /* 已释放或合成指针 */ }
    }
    tileDragRef.current = null;
    tileDropRef.current = null;
    setTileDrop(null);
    setTileDragActive(false);
  }, []);

  /* 兜底：看板卸载（登出/异常切换）时清掉挂在 body 上的跟手浮层 */
  useEffect(
    () => () => {
      const t = tileDragRef.current;
      if (!t) return;
      if (t.sourceEl) t.sourceEl.style.opacity = "";
      if (t.ghost && t.ghost.parentNode) t.ghost.parentNode.removeChild(t.ghost);
      tileDragRef.current = null;
    },
    []
  );

  const setTileHint = useCallback((hint) => {
    const prev = tileDropRef.current;
    if (prev === hint) return;
    if (prev && hint && prev.cardId === hint.cardId && prev.folderId === hint.folderId && prev.index === hint.index) return;
    tileDropRef.current = hint;
    setTileDrop(hint);
  }, []);

  /* 目标分组 = 指针下的分组卡；插入位按目标磁贴网格的行列中点计算 */
  const computeTileHint = useCallback((clientX, clientY) => {
    const el = document.elementFromPoint(clientX, clientY);
    const card = el && el.closest ? el.closest(".board-card") : null;
    if (!card || !card.dataset.id || !card.dataset.id.startsWith("f:")) return null;
    const body = card.querySelector(".board-widget-body[data-drop-folder]");
    if (!body) return null;
    const tiles = body.querySelectorAll(".bt");
    let index = tiles.length;
    for (let i = 0; i < tiles.length; i++) {
      const r = tiles[i].getBoundingClientRect();
      if (clientY < r.top + r.height / 2) { index = i; break; }
      if (clientY <= r.bottom && clientX < r.left + r.width / 2) { index = i; break; }
    }
    return { cardId: card.dataset.id, folderId: body.dataset.dropFolder, index };
  }, []);

  const onBoardPointerDown = useCallback(
    (e) => {
      if (!dndEnabled || e.button > 0) return;
      dragRef.current = null; // 自愈：清掉可能残留的旧拖拽态，保证新交互必定可用
      cleanupTileDrag();
      const header = e.target.closest(".board-widget-header");
      if (header) {
        const card = header.closest(".board-card");
        const container = colsRef.current;
        if (!card || !container || !card.dataset.id) return;
        const cardRect = card.getBoundingClientRect();
        // 指针捕获：拖拽中在容器外松开也能收到 pointerup，避免拖拽状态卡死
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成指针无 capture */ }
        dragRef.current = {
          pending: true,
          id: card.dataset.id,
          startX: e.clientX,
          startY: e.clientY,
          grabDX: e.clientX - cardRect.left,
          grabDY: e.clientY - cardRect.top,
          cardW: cardRect.width,
          curX: e.clientX,
          curY: e.clientY,
        };
        return;
      }
      if (e.pointerType === "touch") return; // 触屏保留页面滚动，磁贴拖拽仅鼠标/触控笔
      const tile = e.target.closest(".bt");
      if (!tile) return;
      const card = tile.closest(".board-card");
      const body = card && card.querySelector(".board-widget-body[data-drop-folder]");
      const id = tile.dataset.itemId;
      if (!card || !body || !id) return;
      const rect = tile.getBoundingClientRect();
      tileDragRef.current = {
        pending: true,
        id,
        sourceFolderId: body.dataset.dropFolder,
        sourceEl: tile,
        startX: e.clientX,
        startY: e.clientY,
        grabDX: e.clientX - rect.left,
        grabDY: e.clientY - rect.top,
        curX: e.clientX,
        curY: e.clientY,
        pointerId: e.pointerId,
        ghost: null,
      };
    },
    [dndEnabled, cleanupTileDrag]
  );

  /* 悬停列与插入位：列 = x 落入的等宽区间；插入位 = 指针越过该列各卡中点的位置 */
  const computeHint = useCallback((clientX, clientY) => {
    const container = colsRef.current;
    if (!container) return null;
    const rect = container.getBoundingClientRect();
    const pitch = rect.width / colCount;
    const c = Math.max(0, Math.min(colCount - 1, Math.floor((clientX - rect.left) / pitch)));
    const cards = container.querySelectorAll(`.board-col[data-col="${c}"] .board-card:not(.dragging-src)`);
    let index = cards.length;
    cards.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        index = Math.min(index, i);
      }
    });
    return { col: c, index };
  }, [colCount]);

  const onBoardPointerMove = useCallback(
    (e) => {
      const d = dragRef.current;
      if (d) {
        d.curX = e.clientX;
        d.curY = e.clientY;
        if (d.pending) {
          if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
          d.pending = false;
          setDragW(d.cardW);
          setDragId(d.id);
        }
        // 直接同步处理（不用 rAF：个别内嵌 webview 会停发 rAF 帧回调，拖拽会卡死在起始位）。
        // 单次开销 = 一次样式写入 + 少量 getBoundingClientRect，且 hint 有相等性守卫，不会渲染风暴。
        const g = ghostRef.current;
        if (g) {
          g.style.transform = `translate(${d.curX - d.grabDX}px, ${d.curY - d.grabDY}px)`;
          g.style.visibility = "visible"; // 首帧定位后再显示，避免左上角闪现
        }
        const hint = computeHint(d.curX, d.curY);
        if (hint) setDropHint((prev) => (prev && prev.col === hint.col && prev.index === hint.index ? prev : hint));
        return;
      }
      const t = tileDragRef.current;
      if (!t) return;
      t.curX = e.clientX;
      t.curY = e.clientY;
      if (t.pending) {
        if (Math.hypot(e.clientX - t.startX, e.clientY - t.startY) < DRAG_THRESHOLD) return;
        t.pending = false;
        try { colsRef.current?.setPointerCapture(e.pointerId); } catch { /* 合成指针无 capture */ }
        const tileRect = t.sourceEl.getBoundingClientRect();
        const ghost = document.createElement("div");
        ghost.className = "board-tile-ghost";
        ghost.style.width = `${tileRect.width}px`;
        const clone = t.sourceEl.cloneNode(true);
        clone.removeAttribute("href");
        clone.removeAttribute("id");
        clone.style.pointerEvents = "none";
        const boardEl = t.sourceEl.closest(".bookmark-board");
        if (boardEl) {
          const bs = getComputedStyle(boardEl);
          for (const k of ["--pt-icon-min", "--pt-icon-pct", "--pt-icon-max"]) {
            ghost.style.setProperty(k, bs.getPropertyValue(k));
          }
        }
        ghost.appendChild(clone);
        ghost.style.visibility = "hidden";
        document.body.appendChild(ghost);
        t.ghost = ghost;
        t.sourceEl.style.opacity = "0.35";
        setTileDragActive(true);
      }
      if (t.ghost) {
        t.ghost.style.transform = `translate(${t.curX - t.grabDX}px, ${t.curY - t.grabDY}px)`;
        t.ghost.style.visibility = "visible";
      }
      setTileHint(computeTileHint(t.curX, t.curY));
    },
    [computeHint, computeTileHint, setTileHint]
  );

  const onBoardPointerUp = useCallback(() => {
    const t = tileDragRef.current;
    if (t) {
      const dragged = !t.pending;
      const drop = tileDropRef.current;
      if (dragged && drop) {
        let samePlace = false;
        if (drop.folderId === t.sourceFolderId) {
          const folder = findNode(data, drop.folderId)?.node;
          const from = folder?.children ? folder.children.findIndex((c) => c.id === t.id) : -1;
          if (from >= 0 && (drop.index === from || drop.index === from + 1)) samePlace = true;
        }
        if (!samePlace) col.moveNode(t.id, drop.folderId, drop.index);
      }
      if (dragged) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
      cleanupTileDrag();
      return;
    }
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    const drop = dropRef.current; // 读最新预览（不依赖闭包 flush 时序）
    if (drop) {
      const cols = baseCols.map((c) => c.filter((id) => id !== drop.dragId));
      const target = [...cols[drop.dropHint.col]];
      target.splice(Math.min(drop.dropHint.index, target.length), 0, drop.dragId);
      cols[drop.dropHint.col] = target;
      col.setLayout(columnsToLayout(cols));
    }
    setDragId(null);
    setDropHint(null);
  }, [baseCols, col, data, cleanupTileDrag]);
  const dropRef = useRef(null); // up 时读最新预览（不依赖闭包 flush 时序）
  useEffect(() => {
    dropRef.current = dragId && dropHint ? { dragId, dropHint } : null;
  }, [dragId, dropHint]);
  const onBoardPointerCancel = useCallback(() => {
    if (tileDragRef.current) {
      cleanupTileDrag();
      return;
    }
    dragRef.current = null;
    setDragId(null);
    setDropHint(null);
  }, [cleanupTileDrag]);

  const openFolderManage = useCallback((id) => setManage({ type: "folder", id }), []);
  const openFolderBrowser = useCallback((id) => setBrowsing(id), []);

  const submitNewGroup = () => {
    if (!newGroup.trim()) return;
    col.addFolder(newGroup.trim());
    setNewGroup("");
    setModal(null);
  };
  /* FAB 弹窗支持 Esc 关闭：弹窗开着时全屏遮罩会拦截卡片 ⋯ 的点击，Esc 是唯一键盘逃生口 */
  useEffect(() => {
    if (!modal) return;
    const onKey = (e) => { if (e.key === "Escape") setModal(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modal]);
  const submitWidget = () => {
    const url = safeUrl(wUrl);
    if (!url) return;
    col.addIframe({ title: wTitle.trim() || url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""), url });
    setWTitle("");
    setWUrl("");
    setModal(null);
  };
  const submitHistory = () => {
    col.addHistory({ title: hTitle.trim() || "浏览历史" });
    setHTitle("");
    setModal(null);
  };

  /* 未登录：全屏引导门（登录 / 注册） */
  if (!hasUid) return <GateScreen col={col} containerRef={setBoardEl} />;

  if (!data) {
    if (status === "boot" || status === "loading") {
      return (
        <div className="bookmark-board" ref={setBoardEl}>
          <div className="board-widget" style={{ maxWidth: "420px", margin: "0 auto" }}>
            <div className="bf-header">
              <h3 className="bf-title">正在从云端加载…</h3>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="bookmark-board" ref={setBoardEl}>
        <div className="board-widget" style={{ maxWidth: "420px", margin: "0 auto" }}>
          <div className="bf-header">
            <h3 className="bf-title">加载失败</h3>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem", padding: "0 0.8rem 0.8rem" }}>
            <div className="bt-empty">{col.error || "未知错误"}</div>
            <button type="button" className="bm-add-btn" onClick={() => col.reload()}>
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  const renderWidgetBody = (def, handle) => {
    if (def.kind === "folder")
      return (
        <GroupWidget
          folder={def.folder}
          onOpenFolder={openFolderBrowser}
          onManage={openFolderManage}
          onReorderNode={col.reorderNode}
          openInNewTab={openInNewTab}
          dragHandle={handle}
        />
      );
    if (def.kind === "todo")
      return <TodoWidget widget={def.widget} onRemove={col.removeTodo} onUpdate={col.updateTodo} dragHandle={handle} />;
    if (def.kind === "history")
      return <HistoryWidget widget={def.widget} onRemove={col.removeHistory} onUpdate={col.updateHistory} openInNewTab={openInNewTab} dragHandle={handle} />;
    if (def.kind === "memo")
      return (
        <MemoWidget
          widget={def.widget}
          text={col.memoTexts?.[def.widget.id] || ""}
          onTextChange={col.updateMemoText}
          onRemove={col.removeMemo}
          onUpdate={col.updateMemo}
          memoSaveState={col.memoSaveState}
          memoError={col.memoError}
          onResolveLocal={col.resolveMemoConflictLocal}
          onResolveCloud={col.resolveMemoConflictCloud}
          onFlush={col.flushMemoNow}
          dragHandle={handle}
        />
      );
    return <IframeWidget widget={def.widget} onRemove={col.removeIframe} onUpdate={col.updateIframe} dragHandle={handle} />;
  };

  /* 空看板引导：区分「真的没内容」与「内容被全部隐藏」两种空态 */
  const isEmptyBoard = widgetDefs.length === 0;
  const hasAnyContent =
    !iframeWidgets.length && !todoWidgets.length && !historyWidgets.length && !memoWidgets.length && (folders || []).every((f) => !(f.children || []).length);

  return (
    <div
      className={`bookmark-board board-rgl cols-${colCount}${dragId || tileDragActive ? " dragging" : ""}`}
      data-icon-size={iconSize}
      ref={setBoardEl}
      onDragStart={(e) => e.preventDefault()}
      onClickCapture={(e) => {
        if (!suppressClickRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        suppressClickRef.current = false;
      }}
    >
      {isEmptyBoard && (
        <div className="board-onboarding">
          {hasAnyContent ? (
            <>
              <div className="board-onboarding-title">所有卡片均已隐藏</div>
              <div className="board-onboarding-text">可在 <b>设置 → 外观 → 卡片显隐</b> 中恢复显示</div>
            </>
          ) : (
            <>
              <div className="board-onboarding-title">从收藏开始你的快捷开始页</div>
              <div className="board-onboarding-text">
                点右下角 <b>＋</b> 新建分组或添加小部件；已有浏览器书签可在 <b>设置 → 导入与备份</b> 一键导入
              </div>
            </>
          )}
        </div>
      )}

      <div
        ref={colsRef}
        className="board-cols"
        style={{ gap: GAP }}
        onPointerDown={dndEnabled ? onBoardPointerDown : undefined}
        onPointerMove={dndEnabled ? onBoardPointerMove : undefined}
        onPointerUp={dndEnabled ? onBoardPointerUp : undefined}
        onPointerCancel={dndEnabled ? onBoardPointerCancel : undefined}
      >
        {activeCols.map((ids, ci) => (
          <div className={`board-col${ids.length === 0 ? " empty" : ""}`} key={ci} data-col={ci}>
            {ids.map((id) => {
              const def = defMap.get(id);
              if (!def) return null;
              return (
                <div
                  key={id}
                  data-id={id}
                  className={`board-card${id === dragId ? " dragging-src" : ""}${tileDrop?.cardId === id ? " tile-drop-target" : ""}`}
                >
                  <div
                    className="board-card-inner"
                    style={
                      def.kind === "iframe"
                        ? { minHeight: def.widget?.h || defaultCardH(id) }
                        : def.kind === "memo"
                          ? { height: memoCardHeight(def.widget) }
                          : undefined
                    }
                  >
                    {renderWidgetBody(def, null)}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {/* 拖拽跟手浮层（占位卡在原网格中以虚线呈现） */}
      {dragId && (
        <div ref={ghostRef} className="board-drag-ghost" style={{ width: dragW || undefined, visibility: "hidden" }}>
          <div className="board-widget-header">
            <h3 className="board-widget-title">{defMap.get(dragId)?.title || ""}</h3>
            <span className="board-widget-count">拖动中…</span>
          </div>
        </div>
      )}

      {/* 右下角悬浮按钮（不占网格） */}
      <div className="board-fab-zone">
        {fabOpen && (
          <>
            <button type="button" className="board-fab-overlay" aria-label="关闭菜单" onClick={() => setFabOpen(false)} />
            <div className="board-fab-menu">
              <button type="button" id="fab-new-group" onClick={() => { setModal("group"); setFabOpen(false); }}>
                <FolderIcon className="w-4 h-4" /> 网站收藏
              </button>
              <button type="button" id="fab-new-widget" onClick={() => { setModal("widget"); setFabOpen(false); }}>
                <GridIcon className="w-4 h-4" /> iframe小部件
              </button>
              <button type="button" id="fab-new-todo" onClick={() => { col.addTodo({}); setFabOpen(false); }}>
                <TodoIcon className="w-4 h-4" /> 待办清单
              </button>
              <button type="button" id="fab-new-memo" onClick={() => { col.addMemo({}); setFabOpen(false); }}>
                <MemoIcon className="w-4 h-4" /> 备忘录
              </button>
              {IS_EXT && (
                <button type="button" id="fab-new-history" onClick={() => { setModal("history"); setFabOpen(false); }}>
                  <HistoryIcon className="w-4 h-4" /> 浏览历史
                </button>
              )}
            </div>
          </>
        )}
        <button
          type="button"
          id="fab-main"
          className={`board-fab ${fabOpen ? "open" : ""}`}
          title="网站收藏 / iframe小部件 / 待办清单 / 备忘录 / 浏览历史"
          onClick={() => setFabOpen((o) => !o)}
        >
          <AddIcon className="w-7 h-7" />
        </button>
      </div>

      {modal === "group" && (
        <div className="bf-overlay" onClick={() => setModal(null)}>
          <div className="bf-panel bf-panel-sm" onClick={(e) => e.stopPropagation()}>
            <div className="bf-header">
              <h3 className="bf-title">新建分组</h3>
              <div className="bf-header-right">
                <button type="button" className="bf-close" onClick={() => setModal(null)} title="关闭">
                  <CloseIcon />
                </button>
              </div>
            </div>
            <div className="bm-add">
              <input
                id="ng-input"
                className="bm-input"
                type="text"
                placeholder="分组名称，如 AI 工具"
                autoFocus
                value={newGroup}
                onChange={(e) => setNewGroup(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitNewGroup()}
              />
              <button type="button" id="ng-create-btn" className="bm-add-btn" disabled={!newGroup.trim()} onClick={submitNewGroup}>
                创建分组
              </button>
            </div>
            <div className="bt-empty" style={{ padding: "0 0.8rem 0.8rem" }}>
              新分组卡片出现在末列，可列内排序、跨列拖动
            </div>
          </div>
        </div>
      )}

      {modal === "widget" && (
        <div className="bf-overlay" onClick={() => setModal(null)}>
          <div className="bf-panel bf-panel-sm" onClick={(e) => e.stopPropagation()}>
            <div className="bf-header">
              <h3 className="bf-title">新增 iframe 小部件</h3>
              <div className="bf-header-right">
                <button type="button" className="bf-close" onClick={() => setModal(null)} title="关闭">
                  <CloseIcon />
                </button>
              </div>
            </div>
            <div className="bm-add">
              <input className="bm-input" type="text" placeholder="标题（可选）" value={wTitle} onChange={(e) => setWTitle(e.target.value)} />
              <input
                className="bm-input"
                type="text"
                placeholder="网址，如 grafana.example.com"
                value={wUrl}
                onChange={(e) => setWUrl(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitWidget()}
              />
              <button type="button" className="bm-add-btn" disabled={!wUrl.trim()} onClick={submitWidget}>
                添加
              </button>
            </div>
            <div className="bt-empty" style={{ padding: "0 0.8rem 0.8rem" }}>
              添加后出现在末列；部分网站禁止内嵌会显示空白，可用卡片右上角 ⋯ 打开
            </div>
          </div>
        </div>
      )}

      {modal === "history" && (
        <div className="bf-overlay" onClick={() => setModal(null)}>
          <div className="bf-panel bf-panel-sm" onClick={(e) => e.stopPropagation()}>
            <div className="bf-header">
              <h3 className="bf-title">新增浏览历史</h3>
              <div className="bf-header-right">
                <button type="button" className="bf-close" onClick={() => setModal(null)} title="关闭">
                  <CloseIcon />
                </button>
              </div>
            </div>
            <div className="bm-add">
              <input
                className="bm-input"
                type="text"
                placeholder="标题（可选，默认「浏览历史」）"
                autoFocus
                value={hTitle}
                onChange={(e) => setHTitle(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitHistory()}
              />
              <button type="button" className="bm-add-btn" onClick={submitHistory}>
                创建
              </button>
            </div>
            <div className="bt-empty" style={{ padding: "0 0.8rem 0.8rem" }}>
              展示最近 20 条访问记录，可在卡片内搜索全部历史；仅扩展版可用，记录仅本机读取不上传
            </div>
          </div>
        </div>
      )}

      {manage && <Suspense fallback={null}><ManageSheet col={col} target={manage} onClose={() => setManage(null)} openInNewTab={openInNewTab} /></Suspense>}
      {browsing && (
        <Suspense fallback={null}>
          <FolderBrowser folderId={browsing} data={data} onClose={() => setBrowsing(null)} openInNewTab={openInNewTab} />
        </Suspense>
      )}
    </div>
  );
}
