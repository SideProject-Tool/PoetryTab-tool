/**
 * 看板卡片部件：瓷贴（书签/文件夹）+ 三种卡片（分组 / iframe 小部件 / 待办清单）。
 * 纯展示 + 回调，布局与拖拽由 BookmarkBoard 编排。
 */
import { useState, useEffect, useRef, useMemo, memo } from "react";
import {
  IoOpenOutline as OpenIcon,
  IoTrashOutline as TrashIcon,
  IoReloadOutline as ReloadIcon,
  IoFolderOutline as FolderIcon,
  IoEllipsisHorizontalOutline as MoreIcon,
  IoReorderTwoOutline as ReorderIcon,
  IoCheckmark as CheckIcon,
  IoCheckmarkDoneOutline as ClearDoneIcon,
  IoCloseOutline as CloseIcon,
  IoAddOutline as AddIcon,
  IoCreateOutline as RenameIcon,
  IoSearchOutline as SearchIcon,
} from "react-icons/io5";
import { openUrl, openHistoryPage, IS_EXT, getHistory } from "../../../../platform";
import Popover from "./Popover";
import { safeUrl, genId } from "../../services/collection";
import { TODO_TONES } from "../../services/constants";

const PALETTE = [
  "#c96f5e", "#7b9e56", "#5e89c9", "#b0785e", "#8a6fc9", "#c95e8a", "#5eb0a5", "#c9a35e",
];

function paletteColor(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}

/* ---------- 瓷贴 ---------- */

function TileIcon({ item }) {
  const [failedSrc, setFailedSrc] = useState("");
  const label = item.title || item.url || "?";
  useEffect(() => {
    setFailedSrc("");
  }, [item.favicon]);
  if (item.children) {
    return (
      <span className="bt-icon bt-icon-folder">
        <FolderIcon />
      </span>
    );
  }
  const letter = label.trim().charAt(0).toUpperCase() || "?";
  const tint = paletteColor(label);
  const iconSrc = item.favicon || "";
  if (iconSrc && iconSrc !== failedSrc) {
    return (
      <span className="bt-icon bt-icon-image">
        <img
          src={iconSrc}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailedSrc(iconSrc)}
        />
      </span>
    );
  }
  return (
    <span className="bt-icon" style={{ color: tint, background: tint + "1c" }}>
      {letter}
    </span>
  );
}

const BookmarkTile = memo(function BookmarkTile({ item, openInNewTab }) {
  const url = safeUrl(item.url);
  if (!url) {
    // 云端数据中的失效/不安全 URL：降级为不可点占位，不让异常协议进入 href
    return (
      <span className="bt" style={{ opacity: 0.55, cursor: "default" }} title={item.title || ""}>
        <TileIcon item={item} />
        <span className="bt-label">{item.title || item.url || "无效链接"}</span>
      </span>
    );
  }
  return (
    <a
      href={url}
      className="bt"
      title={item.title}
      data-item-id={item.id}
      data-item-kind="bookmark"
      draggable={false}
      onClick={(e) => {
        e.preventDefault();
        openUrl(url, { newTab: openInNewTab || e.ctrlKey || e.metaKey || e.button === 1 });
      }}
    >
      <TileIcon item={item} />
      <span className="bt-label">{item.title || item.url}</span>
    </a>
  );
});

function FolderTile({ folder, onOpen }) {
  return (
    <button
      type="button"
      className="bt"
      title={folder.title}
      data-item-id={folder.id}
      data-item-kind="folder"
      draggable={false}
      onClick={() => onOpen(folder.id)}
    >
      <TileIcon item={folder} />
      <span className="bt-label">{folder.title}</span>
    </button>
  );
}

const TileGrid = memo(function TileGrid({ items, onOpenFolder, openInNewTab }) {
  return (
    <div className="bt-grid">
      {items.map((item) =>
        item.children ? (
          <FolderTile key={item.id} folder={item} onOpen={onOpenFolder} />
        ) : (
          <BookmarkTile key={item.id} item={item} openInNewTab={openInNewTab} />
        )
      )}
    </div>
  );
});

/* ---------- 三种卡片 ---------- */

/** 分组卡片（子分组 → 标签页；有子分组时隐藏「全部」，直属内容不再展示） */
const GroupWidgetBase = ({ folder, onOpenFolder, onManage, onReorderNode, openInNewTab, dragHandle }) => {
  const subs = folder.children.filter((c) => c.children);
  const direct = folder.children.filter((c) => !c.children);
  const [active, setActive] = useState("");
  /* 子分组标签直接拖拽排序（本地预览，松手一次落库） */
  const [tabOrder, setTabOrder] = useState(null);
  const [tabDragId, setTabDragId] = useState(null);
  const tabsRef = useRef(null);
  const tabDragRef = useRef(null);
  const tabOrderRef = useRef(null);
  const suppressTabClickRef = useRef(false);
  useEffect(() => {
    if (tabDragRef.current) return;
    tabOrderRef.current = null;
    setTabOrder(null);
    setTabDragId(null);
  }, [folder]);
  /* 有子分组时仅展示子分组标签（active 落在子分组上）；无子分组时展示直属内容 */
  const activeSub = subs.some((s) => s.id === active) ? active : (subs[0]?.id || "");
  const items = activeSub
    ? ((folder.children.find((c) => c.id === activeSub) || {}).children || [])
    : direct;
  const shownSubs = tabOrder
    ? tabOrder.map((id) => subs.find((s) => s.id === id)).filter(Boolean)
    : subs;

  const cancelTabDrag = () => {
    tabDragRef.current = null;
    tabOrderRef.current = null;
    setTabOrder(null);
    setTabDragId(null);
  };
  const onTabPointerDown = (e, sub) => {
    e.stopPropagation();
    if (e.button > 0 || e.pointerType === "touch") return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成指针无 capture */ }
    tabDragRef.current = {
      id: sub.id,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      initialOrder: subs.map((s) => s.id),
    };
  };
  const onTabPointerMove = (e) => {
    const d = tabDragRef.current;
    if (!d) return;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 6) return;
      d.moved = true;
      setTabDragId(d.id);
    }
    const container = tabsRef.current;
    if (!container) return;
    const order = tabOrderRef.current || d.initialOrder;
    const others = order.filter((id) => id !== d.id);
    const otherEls = [...container.querySelectorAll(".board-widget-tab")].filter((el) => el.dataset.subId !== d.id);
    let insert = others.length;
    for (let i = 0; i < otherEls.length && i < others.length; i++) {
      const r = otherEls[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) { insert = i; break; }
    }
    const next = [...others.slice(0, insert), d.id, ...others.slice(insert)];
    if (next.join(",") !== order.join(",")) {
      tabOrderRef.current = next;
      setTabOrder(next);
    }
  };
  const onTabPointerUp = () => {
    const d = tabDragRef.current;
    if (!d) return;
    tabDragRef.current = null;
    if (d.moved) {
      suppressTabClickRef.current = true;
      setTimeout(() => { suppressTabClickRef.current = false; }, 0);
      const finalOrder = tabOrderRef.current || d.initialOrder;
      if (finalOrder.join(",") !== d.initialOrder.join(",") && onReorderNode) {
        const others = d.initialOrder.filter((id) => id !== d.id);
        const pos = finalOrder.indexOf(d.id);
        const targetSubId = others[pos]; // 最终落在该子分组之前；undefined = 排到子分组末尾
        const without = folder.children.filter((c) => c.id !== d.id);
        const fullIndex = targetSubId ? without.findIndex((c) => c.id === targetSubId) : without.length;
        if (fullIndex >= 0) onReorderNode(folder.id, d.id, fullIndex);
      }
    }
    tabOrderRef.current = null;
    setTabOrder(null);
    setTabDragId(null);
  };

  return (
    <div className="board-widget board-widget-group">
      <div className={`board-widget-header${subs.length ? " has-tabs" : ""}`} title="按住拖动排序" ref={dragHandle?.ref} {...(dragHandle?.props || {})}>
        <h3 className="board-widget-title">{folder.title || "未命名"}</h3>
        {subs.length > 0 && (
          <div className="board-widget-head-tabs" ref={tabsRef}>
            {shownSubs.map((sub) => (
              <button
                key={sub.id}
                type="button"
                data-sub-id={sub.id}
                title="拖动调整子分组顺序"
                className={`board-widget-tab ${activeSub === sub.id ? "active" : ""}${tabDragId === sub.id ? " dragging" : ""}`}
                onPointerDown={(e) => onTabPointerDown(e, sub)}
                onPointerMove={onTabPointerMove}
                onPointerUp={onTabPointerUp}
                onPointerCancel={cancelTabDrag}
                onClick={() => {
                  if (suppressTabClickRef.current) {
                    suppressTabClickRef.current = false;
                    return;
                  }
                  setActive(sub.id);
                }}
              >
                {sub.title || "未命名"}
              </button>
            ))}
          </div>
        )}
        <div className="board-widget-actions">
          <span className="board-widget-count">{folder.children.length} 项</span>
          <button
            type="button"
            className="board-widget-action"
            title="管理分组"
            onPointerDown={(e) => e.stopPropagation()} // ⋯ 与拖拽状态机隔离：点击必然触发，不受任何拖拽残留影响
            onClick={() => onManage(folder.id)}
          >
            <MoreIcon className="w-4 h-4" />
          </button>
        </div>
      </div>
      <div className="board-widget-body" data-drop-folder={activeSub || folder.id}>
        <TileGrid items={items} onOpenFolder={onOpenFolder} openInNewTab={openInNewTab} />
        {items.length === 0 && <div className="bt-empty">这个分组还没有书签</div>}
      </div>
    </div>
  );
}

/** 卡片标题行内编辑（双击标题或 ⋯ 菜单「重命名」进入）：回车/失焦保存、Esc 取消、清空视为取消 */
function TitleEdit({ initial, onCommit, onCancel }) {
  const [draft, setDraft] = useState(initial);
  const commit = () => {
    const t = draft.trim();
    if (t) onCommit(t);
    else onCancel();
  };
  return (
    <input
      className="board-widget-title-edit"
      value={draft}
      maxLength={60}
      autoFocus
      onPointerDown={(e) => e.stopPropagation()} // 输入框内点击/选字不触发卡片拖拽
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") onCancel();
      }}
      onBlur={commit}
    />
  );
}

/* iframe 挂载错峰：多个部件同时滚入视口时排入队列逐个拉起（约 60ms 间隔），
   避免同帧并发加载多个跨域 iframe 挤占主线程与网络。已卸载卡片的队列项静默跳过 */
const iframeMountQueue = [];
let iframeQueueRunning = false;
function enqueueIframeMount(mount) {
  iframeMountQueue.push(mount);
  if (iframeQueueRunning) return;
  iframeQueueRunning = true;
  const step = () => {
    const mount = iframeMountQueue.shift();
    if (!mount) {
      iframeQueueRunning = false;
      return;
    }
    mount();
    setTimeout(step, 60);
  };
  (window.requestIdleCallback || ((f) => setTimeout(f, 0)))(step);
}

/** iframe 小部件卡片：操作收进 ⋯ 菜单；iframe 视口内才挂载（挂载后本页会话内不重载） */
const IframeWidgetBase = ({ widget, onRemove, onUpdate, dragHandle }) => {
  const [reloadKey, setReloadKey] = useState(0);
  const [menu, setMenu] = useState(null); // {anchor} ⋯ 菜单（Popover 到 body，脱离卡片裁剪）
  const [mounted, setMounted] = useState(false); // 首次滚入视口后保持 true，避免来回滚动反复重载
  const [hDraft, setHDraft] = useState(null); // 自定义高度草稿（字符串，Enter/失焦提交）
  const [renaming, setRenaming] = useState(false); // 标题行内编辑中
  const bodyRef = useRef(null);
  const aliveRef = useRef(true); // 卸载后作废错峰队列里残留的挂载回调
  const queuedRef = useRef(false); // 已入队待挂载，防止重复排队
  useEffect(() => () => { aliveRef.current = false; }, []);
  // 预热目标站点连接：挂载即 preconnect（不等滚入），滚入时 iframe 直连已握手完毕。
  // React 19 自动把 <link rel=preconnect> 提升到 <head> 并按 href 去重
  const iframeOrigin = useMemo(() => {
    const u = safeUrl(widget.url);
    try { return u ? new URL(u).origin : ""; } catch { return ""; }
  }, [widget.url]);

  const commitTitle = (t) => {
    setRenaming(false);
    if (t !== widget.title) onUpdate(widget.id, { title: t });
  };

  /* 提交自定义高度：钳位 200-2000，非法输入回退当前值 */
  const commitH = () => {
    setHDraft((draft) => {
      if (draft === null) return null;
      const n = Math.round(Number(draft));
      if (Number.isFinite(n) && n >= 200 && n <= 2000) onUpdate(widget.id, { h: n });
      return null;
    });
  };

  /* 懒挂载：几何检测 + 滚动/缩放监听；入错峰队列逐个挂载 */
  useEffect(() => {
    if (mounted) return;
    const el = bodyRef.current;
    if (!el) return;
    const check = () => {
      const r = el.getBoundingClientRect();
      if (r.top < window.innerHeight + 300 && r.bottom > -300 && !queuedRef.current) {
        queuedRef.current = true;
        enqueueIframeMount(() => {
          queuedRef.current = false;
          if (aliveRef.current) setMounted(true);
        });
      }
    };
    check();
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check, { passive: true });
    return () => {
      window.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
    };
  }, [mounted]);

  const openInNewTab = () => {
    const u = safeUrl(widget.url);
    if (u) openUrl(u);
  };

  return (
    <div className={`board-widget board-widget-iframe${menu || renaming ? " chrome-pinned" : ""}`}>
      {iframeOrigin && <link rel="preconnect" href={iframeOrigin} />}
      <div className="board-widget-header" title="按住拖动排序" ref={dragHandle?.ref} {...(dragHandle?.props || {})}>
        {renaming ? (
          <TitleEdit initial={widget.title || ""} onCommit={commitTitle} onCancel={() => setRenaming(false)} />
        ) : (
          <h3 className="board-widget-title" title="按住拖动排序 · 双击重命名" onDoubleClick={() => setRenaming(true)}>{widget.title}</h3>
        )}
        <div className="board-widget-actions">
          <div className="widget-menu-anchor">
            <button
              type="button"
              className="board-widget-action"
              title="小部件操作"
              onPointerDown={(e) => e.stopPropagation()} // ⋯ 与拖拽状态机隔离
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                setMenu(menu ? null : { anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
              }}
            >
              <MoreIcon className="w-4 h-4" />
            </button>
            {menu && (
              <Popover anchor={menu.anchor} onClose={() => setMenu(null)} minWidth={176}>
                <div className="widget-menu">
                {onUpdate && (
                  <>
                    <div className="widget-menu-label">高度（像素，200-2000）</div>
                    <div className="widget-menu-heights">
                      {[240, 420, 600, 800].map((px) => (
                        <button
                          key={px}
                          type="button"
                          className={`widget-h-chip${(widget.h || 420) === px ? " on" : ""}`}
                          onClick={() => {
                            onUpdate(widget.id, { h: px });
                            setHDraft(null);
                          }}
                        >
                          {px}
                        </button>
                      ))}
                    </div>
                    <input
                      className="widget-h-input"
                      type="number"
                      min={200}
                      max={2000}
                      step={10}
                      placeholder="自定义…"
                      value={hDraft ?? ""}
                      onChange={(e) => setHDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitH();
                        if (e.key === "Escape") setHDraft(null);
                      }}
                      onBlur={commitH}
                    />
                    <div className="widget-menu-divider" />
                  </>
                )}
                <button type="button" id="iw-rename" onClick={() => { setMenu(null); setRenaming(true); }}>
                  <RenameIcon className="w-4 h-4" /> 重命名
                </button>
                <button type="button" id="iw-reload" onClick={() => { setReloadKey((k) => k + 1); setMenu(null); }}>
                  <ReloadIcon className="w-4 h-4" /> 重新加载
                </button>
                <button type="button" id="iw-open" onClick={() => { openInNewTab(); setMenu(null); }}>
                  <OpenIcon className="w-4 h-4" /> 新窗口打开
                </button>
                <button type="button" className="danger" id="iw-remove" onClick={() => { setMenu(null); onRemove(widget.id); }}>
                  <TrashIcon className="w-4 h-4" /> 删除小部件
                </button>
              </div>
            </Popover>
          )}
          </div>
        </div>
      </div>
      <div className="board-iframe-body" ref={bodyRef}>
        {mounted ? (
          <iframe
            key={reloadKey}
            src={safeUrl(widget.url) || "about:blank"}
            className="board-iframe"
            title={widget.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          />
        ) : (
          <div className="board-iframe-placeholder">滚动到此处后加载内容</div>
        )}
      </div>
      <div className="board-iframe-hint">若页面空白，说明该网站禁止内嵌，点右上角 ⋯ 新窗口打开</div>
    </div>
  );
}

/** 待办清单卡片：未做 / 已做双页签、悬停 + 弹窗新增、每卡底色预设、双击行内编辑、把手卡内拖拽。
 *  无卡片标题；显示按页签分流，落库时把存储顺序规范为未完成段 + 已完成段 */
const TodoWidgetBase = ({ widget, onRemove, onUpdate, dragHandle }) => {
  const [menu, setMenu] = useState(null); // {anchor} ⋯ 菜单（Popover 到 body，脱离卡片裁剪）
  const [addAnchor, setAddAnchor] = useState(null); // {anchor} 右上角 + 的输入浮层
  const [addText, setAddText] = useState(""); // 新增输入（本地态，提交才落库）
  const [tab, setTab] = useState("todo"); // todo=待做 / done=已完成
  const [editId, setEditId] = useState(null); // 行内编辑中的条目 id
  const [editText, setEditText] = useState("");
  const [dragState, setDragState] = useState(null); // {id, idx} 卡内拖拽实时让位（idx = 未完成区内目标位）
  const listRef = useRef(null);
  const dragRef = useRef(null); // {id, fromIdx, curIdx, listEl}

  const items = Array.isArray(widget.items) ? widget.items : [];
  const undone = items.filter((it) => !it.done);
  const done = items.filter((it) => it.done);
  const tone = TODO_TONES.find((t) => t.value === widget.tone) || TODO_TONES[0];
  const toneStyle = { "--pt-card-bg": tone.bg, "--color-base-200": tone.soft, "--color-base-300": tone.edge };
  /* 拖拽中按本地让位序渲染未完成组，否则按存储序 */
  const undoneView = (() => {
    if (!dragState) return undone;
    const rest = undone.filter((it) => it.id !== dragState.id);
    const dragged = undone.find((it) => it.id === dragState.id);
    if (!dragged) return undone;
    return [...rest.slice(0, dragState.idx), dragged, ...rest.slice(dragState.idx)];
  })();
  const tabRows = tab === "done" ? done : undoneView;

  const add = () => {
    const text = addText.trim();
    if (!text) return;
    onUpdate(widget.id, { items: [...items, { id: genId("ti"), text, done: false, createdAt: Date.now() }] });
    setAddText("");
    setAddAnchor(null);
    setTab("todo"); // 新条目一定进入待做页签
  };
  const closeAdd = () => {
    setAddAnchor(null);
    setAddText("");
  };
  const openAdd = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    setMenu(null);
    setAddAnchor({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
  };
  const selectTab = (next) => {
    if (next === tab) return;
    dragRef.current = null;
    setDragState(null);
    setTab(next);
  };
  const toggle = (id) => onUpdate(widget.id, { items: items.map((it) => (it.id === id ? { ...it, done: !it.done } : it)) }, { lazy: true }); // 勾选走慢通道：5 分钟兜底/捎带/关页落库
  const removeItem = (id) => onUpdate(widget.id, { items: items.filter((it) => it.id !== id) });
  const clearDone = () => onUpdate(widget.id, { items: undone });
  const commitEdit = () => {
    if (!editId) return;
    const text = editText.trim();
    if (text) onUpdate(widget.id, { items: items.map((it) => (it.id === editId ? { ...it, text } : it)) }); // 空文本视为取消
    setEditId(null);
    setEditText("");
  };

  /* ---------- 卡内条目拖拽（仅未完成区）：指针几何 + 实时让位，松手一次落库。
     看板拖拽只认 .board-widget-header，与这里互不相干；把手 touch-action:none 让触屏拖动不被滚动接管 ---------- */
  const onHandleDown = (e, item, idx) => {
    if (e.button > 0) return;
    e.stopPropagation(); // 与看板拖拽状态机彻底隔离
    e.preventDefault(); // 防止拖动时选中文字
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 合成指针无 capture */ }
    dragRef.current = { id: item.id, fromIdx: idx, curIdx: idx, listEl: listRef.current };
    setDragState({ id: item.id, idx });
  };

  const onHandleMove = (e) => {
    const d = dragRef.current;
    if (!d || !d.listEl) return;
    const y = e.clientY;
    /* 目标插入位 = 指针以下（按行中点划分）的未完成行数，钳位到合法槽；行几何每次现取，滚动/换行行高都自洽 */
    const rows = [...d.listEl.querySelectorAll(".board-todo-item:not(.done)")];
    let idx = 0;
    for (const el of rows) {
      const r = el.getBoundingClientRect();
      if (y > r.top + r.height / 2) idx += 1;
    }
    idx = Math.max(0, Math.min(rows.length - 1, idx));
    d.curIdx = idx;
    setDragState((s) => (s && s.id === d.id && s.idx === idx ? s : { id: d.id, idx })); // 相等性守卫，避免渲染风暴
    /* 列表上/下边缘自动滚动（列表限高内滚动，不牵动页面） */
    const listRect = d.listEl.getBoundingClientRect();
    const edge = 28;
    if (y < listRect.top + edge) d.listEl.scrollTop -= (edge - (y - listRect.top)) * 0.35;
    else if (y > listRect.bottom - edge) d.listEl.scrollTop += (edge - (listRect.bottom - y)) * 0.35;
  };

  const onHandleUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragState(null);
    if (!d || d.curIdx === d.fromIdx) return;
    const dragged = undone.find((it) => it.id === d.id);
    if (!dragged) return;
    const rest = undone.filter((it) => it.id !== d.id);
    onUpdate(widget.id, { items: [...rest.slice(0, d.curIdx), dragged, ...rest.slice(d.curIdx), ...done] });
  };

  const renderRow = (it, i, draggable) => (
    <div
      key={it.id}
      className={`board-todo-item${it.done ? " done" : ""}${dragState?.id === it.id ? " dragging" : ""}`}
    >
      {draggable ? (
        <button
          type="button"
          className="board-todo-handle"
          title="拖动排序"
          onPointerDown={(e) => onHandleDown(e, it, i)}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
        >
          <ReorderIcon className="w-4 h-4" />
        </button>
      ) : (
        <span className="board-todo-handle-ph" />
      )}
      <button type="button" className="board-todo-check" title={it.done ? "标记为未完成" : "标记完成"} onClick={() => toggle(it.id)}>
        {it.done && <CheckIcon className="w-3 h-3" />}
      </button>
      {editId === it.id ? (
        <input
          className="board-todo-edit"
          value={editText}
          maxLength={200}
          autoFocus
          onChange={(e) => setEditText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitEdit();
            if (e.key === "Escape") setEditId(null);
          }}
          onBlur={commitEdit}
        />
      ) : (
        <span className="board-todo-text" title="双击编辑" onDoubleClick={() => { setEditId(it.id); setEditText(it.text); }}>
          {it.text}
        </span>
      )}
      <button type="button" className="board-todo-del" title="删除条目" onClick={() => removeItem(it.id)}>
        <CloseIcon className="w-3.5 h-3.5" />
      </button>
    </div>
  );

  const showActions = Boolean(menu || addAnchor);
  const emptyText = items.length === 0
    ? "还没有待办，点右上角 + 添加"
    : tab === "done"
      ? "还没有已做的事项"
      : "没有未做的事项";

  return (
    <div
      className={`board-widget board-widget-todo${showActions ? " chrome-pinned" : ""}`}
      style={toneStyle}
      data-tone={tone.value}
    >
      <div className="board-widget-header" title="按住空白处拖动排序" ref={dragHandle?.ref} {...(dragHandle?.props || {})}>
        <div className="board-widget-actions">
          <button
            type="button"
            className="board-widget-action"
            title="添加待办"
            aria-label="添加待办"
            onPointerDown={(e) => e.stopPropagation()} // 与看板拖拽状态机隔离
            onClick={openAdd}
          >
            <AddIcon className="w-4 h-4" />
          </button>
          <div className="widget-menu-anchor">
            <button
              type="button"
              className="board-widget-action"
              title="待办操作"
              onPointerDown={(e) => e.stopPropagation()} // ⋯ 与拖拽状态机隔离
              onClick={(e) => {
                e.stopPropagation();
                setAddAnchor(null);
                const r = e.currentTarget.getBoundingClientRect();
                setMenu(menu ? null : { anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
              }}
            >
              <MoreIcon className="w-4 h-4" />
            </button>
            {menu && (
              <Popover anchor={menu.anchor} onClose={() => setMenu(null)} minWidth={184}>
                <div className="widget-menu">
                  <div className="widget-menu-label">卡片底色</div>
                  <div className="widget-menu-tones">
                    {TODO_TONES.map((t) => (
                      <button
                        key={t.value}
                        type="button"
                        className={`widget-tone${tone.value === t.value ? " on" : ""}`}
                        style={{ background: t.bg }}
                        title={t.label}
                        aria-label={t.label}
                        aria-pressed={tone.value === t.value}
                        onClick={() => onUpdate(widget.id, { tone: t.value })}
                      >
                        {tone.value === t.value && <CheckIcon className="w-3 h-3" />}
                      </button>
                    ))}
                  </div>
                  <button type="button" id="td-clear-done" disabled={!done.length} onClick={() => { clearDone(); setMenu(null); }}>
                    <ClearDoneIcon className="w-4 h-4" /> 清空已完成
                  </button>
                  <div className="widget-menu-divider" />
                  <button type="button" className="danger" id="td-remove" onClick={() => { setMenu(null); onRemove(widget.id); }}>
                    <TrashIcon className="w-4 h-4" /> 删除小部件
                  </button>
                </div>
              </Popover>
            )}
          </div>
        </div>
      </div>
      <div className="board-widget-body board-todo-body">
        <div className="board-todo-tabs" role="tablist" aria-label="待办状态">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "todo"}
            className={`board-todo-tab${tab === "todo" ? " active" : ""}`}
            onClick={() => selectTab("todo")}
          >
            未做 <span className="board-todo-tab-count">{undone.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "done"}
            className={`board-todo-tab${tab === "done" ? " active" : ""}`}
            onClick={() => selectTab("done")}
          >
            已做 <span className="board-todo-tab-count">{done.length}</span>
          </button>
        </div>
        <div className={`board-todo-list${dragState ? " dragging" : ""}`} ref={listRef}>
          {tabRows.length === 0 ? (
            <div className="board-todo-empty">{emptyText}</div>
          ) : (
            tabRows.map((it, i) => renderRow(it, i, tab === "todo"))
          )}
        </div>
      </div>
      {addAnchor && (
        <Popover anchor={addAnchor} onClose={closeAdd} minWidth={224}>
          <div className="todo-add-pop">
            <input
              className="todo-add-input"
              type="text"
              placeholder="添加待办，回车确认"
              maxLength={200}
              autoFocus
              value={addText}
              onChange={(e) => setAddText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) add();
              }}
            />
            <div className="todo-add-actions">
              <span className="todo-add-hint">Enter 添加 · Esc 取消</span>
              <button type="button" className="todo-add-submit" disabled={!addText.trim()} onClick={add}>
                添加
              </button>
            </div>
          </div>
        </Popover>
      )}
    </div>
  );
}

/** 浏览历史时间标注：今天=时分，昨天=「昨天」，更早=M/D */
function histTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return "昨天";
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 浏览历史卡片（仅扩展版）：最近 20 条 + 搜索全部历史；chrome.history 仅本机读取，不上传。
 *  高度可配置（widget.h，参考 iframe 卡），设定后列表填满剩余空间内滚 */
const HistoryWidgetBase = ({ widget, onRemove, onUpdate, openInNewTab, dragHandle }) => {
  const [menu, setMenu] = useState(null); // {anchor} ⋯ 菜单
  const [renaming, setRenaming] = useState(false); // 标题行内编辑中
  const [query, setQuery] = useState(""); // 搜索输入（本地态）
  const [items, setItems] = useState(null); // null = 查询中
  const [reloadKey, setReloadKey] = useState(0); // ⋯ 刷新
  const [hDraft, setHDraft] = useState(null); // 自定义高度草稿（字符串，Enter/失焦提交）
  const commitTitle = (t) => {
    setRenaming(false);
    if (t && t !== widget.title) onUpdate(widget.id, { title: t });
  };

  /* 提交自定义高度：钳位 200-2000，非法输入回退当前值（同 iframe 卡） */
  const commitH = () => {
    setHDraft((draft) => {
      if (draft === null) return null;
      const n = Math.round(Number(draft));
      if (Number.isFinite(n) && n >= 200 && n <= 2000) onUpdate(widget.id, { h: n });
      return null;
    });
  };

  /* 查询防抖 300ms：空关键词 = 最近 20 条；有关键词 = 搜全部历史前 50 条 */
  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      const q = query.trim();
      try {
        const rows = await getHistory(q, q ? 50 : 20);
        if (alive) setItems(rows || []);
      } catch {
        if (alive) setItems([]);
      }
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, reloadKey]);

  const has = Array.isArray(items);
  const h = Number(widget.h) || 0;
  return (
    <div className={`board-widget board-widget-history${h ? " sized" : ""}${menu || renaming ? " chrome-pinned" : ""}`} style={h ? { height: h } : undefined}>
      <div className="board-widget-header" title="按住拖动排序" ref={dragHandle?.ref} {...(dragHandle?.props || {})}>
        {renaming ? (
          <TitleEdit initial={widget.title || ""} onCommit={commitTitle} onCancel={() => setRenaming(false)} />
        ) : (
          <h3 className="board-widget-title" title="按住拖动排序 · 双击重命名" onDoubleClick={() => setRenaming(true)}>
            {widget.title || "浏览历史"}
          </h3>
        )}
        <div className="board-widget-actions">
          <span className="board-widget-count">{has ? `${items.length} 条` : "…"}</span>
          <div className="widget-menu-anchor">
            <button
              type="button"
              className="board-widget-action"
              title="历史操作"
              onPointerDown={(e) => e.stopPropagation()} // ⋯ 与拖拽状态机隔离
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                setMenu(menu ? null : { anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
              }}
            >
              <MoreIcon className="w-4 h-4" />
            </button>
            {menu && (
              <Popover anchor={menu.anchor} onClose={() => setMenu(null)} minWidth={176}>
                <div className="widget-menu">
                  <button type="button" id="wh-rename" onClick={() => { setMenu(null); setRenaming(true); }}>
                    <RenameIcon className="w-4 h-4" /> 重命名
                  </button>
                  <div className="widget-menu-label">高度（像素，200-2000）</div>
                  <div className="widget-menu-heights">
                    {[240, 420, 600, 800].map((px) => (
                      <button
                        key={px}
                        type="button"
                        className={`widget-h-chip${h === px ? " on" : ""}`}
                        onClick={() => {
                          onUpdate(widget.id, { h: px });
                          setHDraft(null);
                        }}
                      >
                        {px}
                      </button>
                    ))}
                  </div>
                  <input
                    className="widget-h-input"
                    type="number"
                    min={200}
                    max={2000}
                    step={10}
                    placeholder="自定义…"
                    value={hDraft ?? ""}
                    onChange={(e) => setHDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitH();
                      if (e.key === "Escape") setHDraft(null);
                    }}
                    onBlur={commitH}
                  />
                  <button type="button" id="wh-reload" onClick={() => { setReloadKey((k) => k + 1); setMenu(null); }}>
                    <ReloadIcon className="w-4 h-4" /> 刷新
                  </button>
                  <div className="widget-menu-divider" />
                  <button type="button" className="danger" id="wh-remove" onClick={() => { setMenu(null); onRemove(widget.id); }}>
                    <TrashIcon className="w-4 h-4" /> 删除小部件
                  </button>
                </div>
              </Popover>
            )}
          </div>
        </div>
      </div>
      {!IS_EXT ? (
        <div className="board-widget-body">
          <div className="bt-empty">浏览历史仅在浏览器扩展版可用（网页版无此权限）</div>
        </div>
      ) : (
        <>
          <div className="board-history-search">
            <SearchIcon className="w-3.5 h-3.5" />
            <input
              className="board-history-input"
              type="text"
              placeholder="搜索全部历史…"
              maxLength={100}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="board-history-list">
            {has && items.length === 0 && (
              <div className="bt-empty">{query.trim() ? "没有匹配的历史记录" : "暂无浏览记录"}</div>
            )}
            {(items || []).map((row, i) => {
              const url = safeUrl(row.url);
              if (!url) return null; // 非 http(s) 已在 platform 层滤除，此处兜底
              return (
                <a
                  key={url + String(row.lastVisitTime) + i}
                  className="bh-row"
                  href={url}
                  title={row.title || row.url}
                  onClick={(e) => {
                    e.preventDefault();
                    openUrl(url, { newTab: openInNewTab || e.ctrlKey || e.metaKey || e.button === 1 });
                  }}
                >
                  <TileIcon item={row} />
                  <span className="bh-title">{row.title || row.url}</span>
                  <span className="bh-time">{histTime(row.lastVisitTime)}</span>
                </a>
              );
            })}
          </div>
          <button
            type="button"
            className="board-history-all"
            title="打开浏览器的历史记录页"
            onClick={() => openHistoryPage()}
          >
            <OpenIcon className="w-3.5 h-3.5" /> 查看全部历史
          </button>
        </>
      )}
    </div>
  );
}

/* memo 比较器忽略 dragHandle：dnd 的 attributes/listeners 每渲染都是新对象，
   但监听器按卡片 id 闭包稳定，忽略其引用变化不影响功能，可避免拖拽期全树重渲染 */
export const GroupWidget = memo(
  GroupWidgetBase,
  (a, b) =>
    a.folder === b.folder &&
    a.onOpenFolder === b.onOpenFolder &&
    a.onManage === b.onManage &&
    a.onReorderNode === b.onReorderNode &&
    a.openInNewTab === b.openInNewTab
);
export const IframeWidget = memo(IframeWidgetBase, (a, b) => a.widget === b.widget && a.onRemove === b.onRemove && a.onUpdate === b.onUpdate);
export const TodoWidget = memo(TodoWidgetBase, (a, b) => a.widget === b.widget && a.onRemove === b.onRemove && a.onUpdate === b.onUpdate);
export const HistoryWidget = memo(
  HistoryWidgetBase,
  (a, b) =>
    a.widget === b.widget &&
    a.onRemove === b.onRemove &&
    a.onUpdate === b.onUpdate &&
    a.openInNewTab === b.openInNewTab
);
export { TileGrid };
