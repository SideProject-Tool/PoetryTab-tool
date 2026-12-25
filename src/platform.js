/**
 * 平台适配层：插件（Chrome 扩展）与网页共用同一套界面代码，
 * 仅在这里收敛宿主环境差异。
 */

export const IS_EXT =
  typeof globalThis.chrome !== "undefined" && !!globalThis.chrome.runtime?.id;

/**
 * 扩展端「当前标签页替换」：
 * 扩展页（chrome-extension://）直接改 location 属于扩展来源的跨站导航，
 * 部分站点会因此不发送 SameSite=Strict 会话 Cookie（或按 Sec-Fetch-Site 拒绝）。
 * 改用浏览器标签 API 以目标网址新建标签页（与新开标签页模式完全相同的导航路径），
 * 再关闭原标签页；保留原窗口/位置/固定/分组状态，用户看来仍是当前标签页被替换。
 * 标签 API 不可用或失败时退回原来的 location 跳转。
 */
let replacingCurrentTab = false;

function replaceCurrentTab(url) {
  const tabs = globalThis.chrome?.tabs;
  const fallback = () => {
    replacingCurrentTab = false;
    window.location.href = url;
  };
  if (replacingCurrentTab) return;
  if (!tabs?.getCurrent || !tabs?.create || !tabs?.remove) return fallback();
  replacingCurrentTab = true;
  (async () => {
    let oldTab;
    try {
      oldTab = await tabs.getCurrent();
      if (!oldTab?.id) throw new Error("no current tab");
    } catch {
      return fallback();
    }
    const props = { url, active: true };
    if (typeof oldTab.windowId === "number") props.windowId = oldTab.windowId;
    if (typeof oldTab.index === "number") props.index = oldTab.index;
    if (oldTab.pinned) props.pinned = true;
    let created;
    try {
      created = await tabs.create(props);
    } catch {
      return fallback();
    }
    if (!created?.id) return fallback();
    if (typeof oldTab.groupId === "number" && oldTab.groupId >= 0 && tabs.group) {
      try {
        await tabs.group({ groupId: oldTab.groupId, tabIds: [created.id] });
      } catch {
        /* 分组未能保留不影响打开 */
      }
    }
    try {
      await tabs.remove(oldTab.id);
    } catch {
      /* 原标签页未能关闭时至少已打开目标页 */
      replacingCurrentTab = false;
    }
  })();
}

/** 打开网址：newTab=true 新开前台标签页，false 在当前标签页替换（扩展/网页一致；默认新开） */
export function openUrl(url, { newTab = true } = {}) {
  if (!url) return;
  if (IS_EXT) {
    if (newTab) globalThis.chrome.tabs.create({ url, active: true });
    else replaceCurrentTab(url);
  } else if (newTab) {
    window.open(url, "_blank", "noopener");
  } else {
    window.location.href = url;
  }
}

/**
 * 浏览器书签树（仅扩展端，需 manifest 的 bookmarks 权限）。
 * 返回 [{title, children:[{title,url}|子文件夹]}]；网页端或不支持时返回 null。
 * chrome.bookmarks 的根节点（"root"）与"移动设备书签"空树一并剔除。
 */
export async function getBrowserBookmarks() {
  if (!IS_EXT || !globalThis.chrome?.bookmarks?.getTree) return null;
  const tree = await new Promise((resolve, reject) => {
    globalThis.chrome.bookmarks.getTree((res) =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(res)
    );
  });
  const mapChildren = (nodes) =>
    (nodes || [])
      .filter((n) => n.id !== "0") // 0 是虚拟根
      .map((n) =>
        n.url
          ? { title: n.title || n.url, url: n.url }
          : { title: n.title || "未命名文件夹", children: mapChildren(n.children) }
      )
      .filter((n) => n.url || (n.children && n.children.length));
  const roots = tree[0]?.children || [];
  return mapChildren(roots);
}

/** 打开浏览器自带的历史记录页：Edge 为 edge://history，其余 Chromium 系（Chrome/Brave/Opera）为 chrome://history */
export function openHistoryPage() {
  const url = /Edg\//.test(typeof navigator !== "undefined" ? navigator.userAgent : "")
    ? "edge://history/"
    : "chrome://history/";
  openUrl(url);
}

/**
 * 浏览历史（仅扩展端，需 manifest 的 history 权限；仅本机读取，永不上传）。
 * query 为空 = 最近访问记录；否则按标题/网址搜索全部历史。按 lastVisitTime 倒序。
 * 返回 [{title, url, lastVisitTime}]（已滤除非 http(s) 协议行）；网页端或不支持时返回 null。
 */
export async function getHistory(query = "", maxResults = 20) {
  if (!IS_EXT || !globalThis.chrome?.history?.search) return null;
  const rows = await new Promise((resolve, reject) => {
    globalThis.chrome.history.search({ text: query, maxResults, startTime: 0 }, (res) =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(res)
    );
  });
  return (rows || []).filter((r) => /^https?:\/\//i.test(r.url || ""));
}
