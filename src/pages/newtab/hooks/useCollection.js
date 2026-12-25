import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
  CLOUD_SYNC,
  ICON_SIZE_OPTIONS,
  BACKGROUND_IMAGES,
  TODO_TONES,
  MEMO_TEXT_MAX,
  MEMO_HEIGHT_MIN,
  MEMO_HEIGHT_MAX,
  POEM_FONT_SIZE_DEFAULT,
  POEM_FONT_SIZE_MIN,
  POEM_FONT_SIZE_MAX,
  defaultPoemColor,
} from "../services/constants";
import {
  addChildToFolder,
  updateItem,
  removeItem,
  moveNodesTo as moveToFolderSvc,
  moveNode as moveNodeSvc,
  reorderItem,
  genId,
  SETTINGS_DEFAULTS,
  POEM_LIB_DEFAULTS,
  normalizePoemLib,
  addCustomPoem,
  updatePoemEntry,
  removeCustomPoem,
  setPoemHidden as setPoemHiddenSvc,
} from "../services/collection";
import { countLinks, mergeImportedTree } from "../services/bookmarks";
import { readCacheLocal, writeCache as writeLocalCache, readCacheIdb } from "../services/localCache";
import {
  fileToBackgroundBlob,
  uploadBackgroundImage,
  primeCustomBackground,
} from "../services/background";

/*
 * 用户体系与云同步
 *
 * 认证流程（密码永不明文传输/存储）：
 *   注册  客户端生成随机盐 → PBKDF2-SHA256(密码, 盐, 600k) → authKey 提交
 *   登录  /api/challenge 拿一次性挑战 + 盐 → 重派生 authKey → HMAC(authKey, challenge) 应答
 *         网络级失败自动换新挑战重试一次（iOS 第三方浏览器直连云边缘常黑洞）
 *   超时  所有 API 统一 15s，用手动 AbortController+setTimeout（iOS WKWebView 壳浏览器里
 *         AbortSignal.timeout 不触发，请求黑洞时 fetch 永不落定，曾致登录永久卡死）
 *   会话  登录后持无状态令牌（30 天），此后数据读写仅凭令牌
 *
 * 同步策略（2026-12 起，按“Cloudflare 占用量尽可能低 / 能缓存就缓存”的取向）：
 *   主数据（收藏/设置/卡片/词库/布局）完全手动：
 *     打开只读本地缓存（localStorage 快读，失效/写满时 IndexedDB 兜底），不自动 GET；
 *     编辑只改本地并写缓存、标记未上传，不自动 PUT，无防抖/关页上传/定时重试；
 *     只有设置面板「上传到云端」才 PUT、「从云端恢复」才 GET。
 *   备忘录文本独立快速通道：
 *     文本单独存 /api/memos + pt/memos/<uid>.json，独立 savedAt/ETag/CAS；
 *     每次页面可见打开/刷新只发一次条件 GET；文本自动防抖 500ms 保存（关页 keepalive 兜底）；
 *     不轮询、不保持长连接；保存冲突在备忘录卡片内单独处理，不影响主数据。
 *   主数据手动上传成功后经 BroadcastChannel 通知同浏览器其他标签页；备忘录不广播，
 *   已打开的标签页不实时更新（按确认：只保证新开/刷新时可见）。
 *
 * 本地缓存（按 uid 分槽，见 services/localCache.js）：
 *   localStorage：pt.cache.<uid>（主数据）/ pt.memo.<uid>（备忘录文本）
 *   IndexedDB：localStorage 写入失败时兜底；启动时 localStorage 缺失再异步读 IndexedDB
 *
 * 状态机 status：idle 未登录 / boot 启动恢复中 / loading 手动拉取中 / ready 就绪 / error 网络异常
 * 主数据 saveState：saved 已上传 / dirty 本地有未上传修改 / saving 手动上传中 / error 上传失败 / conflict 云端有更新待选择
 * 备忘录 memoSaveState：saved 已同步 / pending 等待保存 / saving 保存中 / error 保存失败 / conflict 云端有更新待选择
 */

const UID_KEY = "pt.uid";
const SESSION_KEY = "pt.session";
const ITER_DEFAULT = 600000;
const FETCH_TIMEOUT = 15000; // 网络请求超时：避免挂死在 saving/boot
const MEMO_SAVE_DEBOUNCE = 500; // 备忘录文本停止输入后落库
const MEMO_SAVE_MAX_WAIT = 3000; // 备忘录持续输入最长 3s 强制落库一次

/* ---------- WebCrypto 工具 ---------- */
const enc = new TextEncoder();
function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hexStr) {
  const a = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(hexStr.substr(i * 2, 2), 16);
  return a;
}
function randomHex(byteLen) {
  const a = new Uint8Array(byteLen);
  crypto.getRandomValues(a);
  return bytesToHex(a);
}
async function hmacHex(keyHex, msg) {
  const key = await crypto.subtle.importKey("raw", hexToBytes(keyHex), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function deriveAuthKey(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations },
    key,
    256
  );
  return bytesToHex(bits);
}

/* ---------- API（统一 15s 超时） ---------- */
async function fetchJson(url, init = {}) {
  // 超时必须用手动 AbortController+setTimeout，不能用 AbortSignal.timeout：
  // iOS 第三方浏览器（Edge/Chrome 等 WKWebView 壳）里该信号不触发，请求被网络黑洞
  // 吞掉时 fetch 永不落定，登录会永远卡在「正在登录…」且无任何报错
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    let json = null;
    try { json = await res.json(); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, json };
  } catch {
    return { status: 0, json: null }; // 网络不可达/超时
  } finally {
    clearTimeout(timer);
  }
}
async function apiPost(path, body) {
  return fetchJson(CLOUD_SYNC.url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
/** GET 主数据；携带 If-None-Match 时命中返回 {status:304}（仅手动调用，不用于启动自动校验） */
async function apiGetData(session, etag) {
  const headers = { Authorization: `Bearer ${session}` };
  if (etag) headers["If-None-Match"] = `"${etag}"`;
  return fetchJson(CLOUD_SYNC.url + "/api/data", { headers });
}
async function apiPutData(session, data, baseSavedAt) {
  return fetchJson(CLOUD_SYNC.url + "/api/data", {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${session}`,
      "Content-Type": "application/json",
      "X-Base-SavedAt": baseSavedAt || "",
    },
    body: JSON.stringify(data),
  });
}
/** 备忘录文本（独立对象/版本） */
async function apiGetMemos(session, etag) {
  const headers = { Authorization: `Bearer ${session}` };
  if (etag) headers["If-None-Match"] = `"${etag}"`;
  return fetchJson(CLOUD_SYNC.url + "/api/memos", { headers });
}
async function apiPutMemos(session, texts, baseSavedAt) {
  return fetchJson(CLOUD_SYNC.url + "/api/memos", {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${session}`,
      "Content-Type": "application/json",
      "X-Base-SavedAt": baseSavedAt || "",
    },
    body: JSON.stringify({ texts }),
  });
}

/* ---------- 本地缓存（按 uid 分槽；localStorage 快读 + IndexedDB 兜底） ---------- */
function normalizeMainCache(rec, uid) {
  if (!rec || rec.uid !== uid || !rec.data || !Array.isArray(rec.data.folders)) return null;
  return { savedAt: rec.savedAt || "", dirty: !!rec.dirty, data: ensureShape(rec.data) };
}
function readMainCacheLocal(uid) {
  if (!uid) return null;
  return normalizeMainCache(readCacheLocal("main", uid), uid);
}
async function readMainCacheAny(uid) {
  if (!uid) return null;
  const local = readMainCacheLocal(uid);
  if (local) return local;
  return normalizeMainCache(await readCacheIdb("main", uid), uid);
}
function writeMainCache(uid, data, savedAt, dirty) {
  if (!uid) return;
  writeLocalCache("main", uid, {
    v: 2,
    uid,
    savedAt: savedAt || "",
    dirty: !!dirty,
    data,
    cachedAt: Date.now(),
  }).catch(() => { /* 写缓存失败不影响主流程 */ });
}

function normalizeMemoTexts(input) {
  const out = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [id, text] of Object.entries(input)) {
      if (typeof id === "string" && id && typeof text === "string") {
        out[id] = text.length > MEMO_TEXT_MAX ? text.slice(0, MEMO_TEXT_MAX) : text;
      }
    }
  }
  return out;
}
function sameMemoTexts(a, b) {
  const ak = Object.keys(a || {});
  const bk = Object.keys(b || {});
  if (ak.length !== bk.length) return false;
  for (const k of ak) if ((a[k] || "") !== (b[k] || "")) return false;
  return true;
}
function normalizeMemoCache(rec, uid) {
  if (!rec || rec.uid !== uid || !rec.texts || typeof rec.texts !== "object") return null;
  return { savedAt: rec.savedAt || "", dirty: !!rec.dirty, texts: normalizeMemoTexts(rec.texts) };
}
function readMemoCacheLocal(uid) {
  if (!uid) return null;
  return normalizeMemoCache(readCacheLocal("memo", uid), uid);
}
async function readMemoCacheAny(uid) {
  if (!uid) return null;
  const local = readMemoCacheLocal(uid);
  if (local) return local;
  return normalizeMemoCache(await readCacheIdb("memo", uid), uid);
}
function writeMemoCache(uid, texts, savedAt, dirty) {
  if (!uid) return;
  writeLocalCache("memo", uid, {
    v: 1,
    uid,
    savedAt: savedAt || "",
    dirty: !!dirty,
    texts,
    cachedAt: Date.now(),
  }).catch(() => { /* 写缓存失败不影响主流程 */ });
}

/* ---------- 跨标签页广播：主数据手动上传成功后通知同浏览器其他标签页 ---------- */
const SYNC_CHANNEL = "poetry-tab-sync";
let syncSendChannel = null;
if (typeof BroadcastChannel !== "undefined") {
  try { syncSendChannel = new BroadcastChannel(SYNC_CHANNEL); } catch { /* 不支持或受限环境：不广播 */ }
}
function broadcastSync(msg) {
  try { syncSendChannel?.postMessage(msg); } catch { /* 广播失败不影响主流程 */ }
}

/* ---------- Hook ---------- */
export function useCollection() {
  const [uid, setUid] = useState(() => localStorage.getItem(UID_KEY) || "");
  const [session, setSession] = useState(() => localStorage.getItem(SESSION_KEY) || "");
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const uidRef = useRef(uid);
  uidRef.current = uid;
  const hasUid = Boolean(uid && session);

  const cachedBoot = useRef(); // 启动读一次主数据本地缓存（undefined=尚未读取；null=确认无缓存）
  if (cachedBoot.current === undefined) {
    cachedBoot.current = uid ? readMainCacheLocal(uid) : null;
  }
  const memoBootRef = useRef();
  if (memoBootRef.current === undefined) {
    memoBootRef.current = uid ? readMemoCacheLocal(uid) : null;
  }
  const initialMemoCache = memoBootRef.current;

  const initialData = cachedBoot.current?.data || null;
  const [data, setData] = useState(() => initialData);
  const [status, setStatus] = useState(() => (session ? "boot" : "idle"));
  const [error, setError] = useState("");
  const [saveState, setSaveState] = useState(() => (cachedBoot.current?.dirty ? "dirty" : "saved")); // saved | dirty | saving | error | conflict
  const saveStateRef = useRef(saveState);
  const [oversize, setOversize] = useState(false); // 云端 8MB 超限（413）
  const [savedAt, setSavedAt] = useState(() => cachedBoot.current?.savedAt || "");
  const [dirty, setDirty] = useState(() => !!cachedBoot.current?.dirty);
  const dirtyRef = useRef(!!cachedBoot.current?.dirty);
  const dataRef = useRef(data);
  const baseSavedAtRef = useRef(cachedBoot.current?.savedAt || ""); // 乐观锁：客户端持有的云端主数据版本
  const conflictCloudSavedAtRef = useRef(""); // 冲突时云端的版本号：用户确认以本地为准上传时使用
  const oversizeRef = useRef(false);
  const uploadInFlightRef = useRef(false);
  useEffect(() => { dataRef.current = data; }, [data]);

  /* ---------- 备忘录快速通道状态 ---------- */
  const [memoTexts, setMemoTexts] = useState(() => initialMemoCache?.texts || {});
  const memoTextsRef = useRef(initialMemoCache?.texts || {});
  const [memoSaveState, setMemoSaveState] = useState(() => (initialMemoCache?.dirty ? "pending" : "saved")); // saved | pending | saving | error | conflict
  const memoSaveStateRef = useRef(memoSaveState);
  const [memoError, setMemoError] = useState("");
  const memoErrorRef = useRef("");
  const [memoDirty, setMemoDirty] = useState(!!initialMemoCache?.dirty);
  const memoDirtyRef = useRef(!!initialMemoCache?.dirty);
  const memoSavedAtRef = useRef(initialMemoCache?.savedAt || "");
  const memoConflictCloudSavedAtRef = useRef("");
  const memoTimerRef = useRef(null);
  const memoMaxTimerRef = useRef(null);
  const memoInFlightRef = useRef(false);
  const memoCacheReadyForRef = useRef(initialMemoCache || !uid ? uid : "");
  const [memoCacheLoaded, setMemoCacheLoaded] = useState(() => !!initialMemoCache || !uid);

  const updateSaveState = useCallback((s) => { saveStateRef.current = s; setSaveState(s); }, []);
  const updateDirty = useCallback((v) => { dirtyRef.current = v; setDirty(v); }, []);
  const updateMemoSaveState = useCallback((s) => { memoSaveStateRef.current = s; setMemoSaveState(s); }, []);
  const updateMemoDirty = useCallback((v) => { memoDirtyRef.current = v; setMemoDirty(v); }, []);
  const updateMemoError = useCallback((e) => { memoErrorRef.current = e; setMemoError(e); }, []);

  const clearMemoTimers = useCallback(() => {
    if (memoTimerRef.current) { clearTimeout(memoTimerRef.current); memoTimerRef.current = null; }
    if (memoMaxTimerRef.current) { clearTimeout(memoMaxTimerRef.current); memoMaxTimerRef.current = null; }
  }, []);

  const applyMemoCache = useCallback((cached) => {
    memoTextsRef.current = cached.texts;
    setMemoTexts(cached.texts);
    memoSavedAtRef.current = cached.savedAt || "";
    updateMemoDirty(!!cached.dirty);
    memoConflictCloudSavedAtRef.current = "";
    updateMemoSaveState(cached.dirty ? "pending" : "saved");
    updateMemoError("");
  }, [updateMemoDirty, updateMemoSaveState, updateMemoError]);

  const clearMemoState = useCallback(() => {
    clearMemoTimers();
    memoInFlightRef.current = false;
    memoTextsRef.current = {};
    setMemoTexts({});
    memoSavedAtRef.current = "";
    updateMemoDirty(false);
    memoConflictCloudSavedAtRef.current = "";
    updateMemoSaveState("saved");
    updateMemoError("");
  }, [clearMemoTimers, updateMemoDirty, updateMemoSaveState, updateMemoError]);

  const applyMainCache = useCallback((cached) => {
    const d = cached.data;
    dataRef.current = d;
    setData(d);
    baseSavedAtRef.current = cached.savedAt || "";
    setSavedAt(cached.savedAt || "");
    updateDirty(!!cached.dirty);
    conflictCloudSavedAtRef.current = "";
    oversizeRef.current = false;
    setOversize(false);
    updateSaveState(cached.dirty ? "dirty" : "saved");
    setError("");
  }, [updateDirty, updateSaveState]);

  const applyAuth = useCallback((id, token) => {
    sessionRef.current = token; // 同步更新：登录/注册后立即入队的请求必须拿到新会话
    uidRef.current = id;
    setUid(id);
    setSession(token);
    setStatus("boot");
    // 账号切换/重新登录：先清掉上一段内存状态，等登录响应里的缓存/云端数据处理完再展示，避免闪现上个账号数据
    dataRef.current = null;
    setData(null);
    conflictCloudSavedAtRef.current = "";
    oversizeRef.current = false;
    setOversize(false);
    updateSaveState("saved");
    updateDirty(false);
    setSavedAt("");
    setError("");
    localStorage.setItem(UID_KEY, id);
    localStorage.setItem(SESSION_KEY, token);
  }, [updateDirty, updateSaveState]);
  const clearAuth = useCallback(() => {
    sessionRef.current = ""; // 同步失效：防止在途请求继续携带过期会话
    setUid("");
    setSession("");
    localStorage.removeItem(UID_KEY);
    localStorage.removeItem(SESSION_KEY);
  }, []);

  const resetToIdle = useCallback(() => {
    // 不清本地缓存：按 uid 分槽保留未上传修改，同账号重新登录仍可见
    conflictCloudSavedAtRef.current = "";
    baseSavedAtRef.current = "";
    dirtyRef.current = false;
    cachedBoot.current = null;
    setUid("");
    setSession("");
    uidRef.current = "";
    sessionRef.current = "";
    dataRef.current = null;
    setData(null);
    setStatus("idle");
    setError("");
    updateSaveState("saved");
    updateDirty(false);
    setSavedAt("");
    setOversize(false);
    clearMemoState();
  }, [clearMemoState, updateSaveState, updateDirty]);

  /** 手动从云端下载并整份采纳（调用方负责先确认丢弃本地未上传修改） */
  const adoptCloud = useCallback(async () => {
    if (!sessionRef.current) return { ok: false, error: "尚未登录" };
    const session = sessionRef.current;
    const uid = uidRef.current;
    const latest = await apiGetData(session);
    if (sessionRef.current !== session || uidRef.current !== uid) return { ok: false, error: "会话已变更" };
    if (latest.status === 401) {
      resetToIdle();
      return { ok: false, error: "登录已过期，请重新登录" };
    }
    if (latest.status !== 200 || !latest.json) {
      return { ok: false, error: latest.status === 0 ? "网络异常，无法从云端恢复" : `云端异常 (HTTP ${latest.status})` };
    }
    const cloud = latest.json.data;
    const cloudSavedAt = latest.json.savedAt || "";
    if (cloud) {
      const shaped = ensureShape(cloud);
      dataRef.current = shaped;
      setData(shaped);
      writeMainCache(uid, shaped, cloudSavedAt, false);
      baseSavedAtRef.current = cloudSavedAt;
      setSavedAt(cloudSavedAt);
      conflictCloudSavedAtRef.current = "";
      oversizeRef.current = false;
      setOversize(false);
      updateDirty(false);
      updateSaveState("saved");
      setError("");
      broadcastSync({ type: "sync", uid, savedAt: cloudSavedAt, data: shaped });
      return { ok: true, savedAt: cloudSavedAt };
    }
    // 云端无主数据：落一份本地默认数据并标记未上传（避免静默清空也不是干净状态）
    const fresh = defaultData();
    dataRef.current = fresh;
    setData(fresh);
    writeMainCache(uid, fresh, "", true);
    baseSavedAtRef.current = "";
    setSavedAt("");
    conflictCloudSavedAtRef.current = "";
    updateDirty(true);
    updateSaveState("dirty");
    return { ok: true, savedAt: "" };
  }, [resetToIdle, updateDirty, updateSaveState]);

  /** 手动上传：唯一的主数据 PUT 入口。opts.overwrite 仅在用户确认“以本地覆盖云端”后传入 */
  const saveNow = useCallback(async (opts = {}) => {
    if (!sessionRef.current || !dataRef.current) return { ok: false, error: "尚未登录" };
    if (uploadInFlightRef.current) return { ok: false, error: "正在上传，请稍候" };
    const force = !!opts.overwrite;
    if (!force && saveStateRef.current === "conflict") {
      return { ok: false, conflict: true, error: "云端有更新，请确认是否以本地覆盖" };
    }
    if (!force && !dirtyRef.current) return { ok: true, skipped: true };
    const base = force ? conflictCloudSavedAtRef.current || baseSavedAtRef.current : baseSavedAtRef.current;
    uploadInFlightRef.current = true;
    updateSaveState("saving");
    setError("");
    const snapshot = dataRef.current;
    const session = sessionRef.current;
    try {
      const r = await apiPutData(session, snapshot, base);
      if (!sessionRef.current || sessionRef.current !== session) {
        return { ok: false, error: "会话已变更" };
      }
      if (r.status === 200) {
        const savedAtNext = (r.json && r.json.savedAt) || "";
        baseSavedAtRef.current = savedAtNext;
        setSavedAt(savedAtNext);
        conflictCloudSavedAtRef.current = "";
        oversizeRef.current = false;
        setOversize(false);
        const upToDate = dataRef.current === snapshot;
        if (upToDate) {
          updateDirty(false);
          writeMainCache(uidRef.current, snapshot, savedAtNext, false);
          updateSaveState("saved");
        } else {
          // 上传期间又改了本地：已上传的是旧快照，本地较新内容仍算未上传
          updateDirty(true);
          writeMainCache(uidRef.current, dataRef.current, savedAtNext, true);
          updateSaveState("dirty");
        }
        broadcastSync({ type: "sync", uid: uidRef.current, savedAt: savedAtNext, data: snapshot });
        setError("");
        return { ok: true, savedAt: savedAtNext, pendingChanges: !upToDate };
      }
      if (r.status === 401) {
        resetToIdle();
        return { ok: false, error: "登录已过期，请重新登录" };
      }
      if (r.status === 409) {
        conflictCloudSavedAtRef.current = (r.json && r.json.savedAt) || "";
        updateDirty(true);
        updateSaveState("conflict");
        const msg = "云端有其他设备的更新，且本地有未上传修改；请选择以本地覆盖或从云端恢复";
        setError(msg);
        return { ok: false, conflict: true, cloudSavedAt: conflictCloudSavedAtRef.current, error: msg };
      }
      if (r.status === 413) {
        oversizeRef.current = true;
        setOversize(true);
        updateDirty(true);
        updateSaveState("error");
        const msg = "数据过大（云端上限 8MB），请导出备份并精简后重试";
        setError(msg);
        return { ok: false, error: msg };
      }
      const msg = r.status === 0 ? "网络异常，上传未完成" : `上传失败 (HTTP ${r.status})`;
      updateDirty(true);
      updateSaveState("error");
      setError(msg);
      return { ok: false, error: msg };
    } finally {
      uploadInFlightRef.current = false;
    }
  }, [resetToIdle, updateDirty, updateSaveState]);

  /* ---------- 备忘录快速通道：读（每次可见打开/刷新一次） ---------- */
  const fetchMemos = useCallback(async () => {
    if (!sessionRef.current || !uidRef.current) return;
    if (memoInFlightRef.current || memoConflictCloudSavedAtRef.current) return;
    const uid = uidRef.current;
    const session = sessionRef.current;
    const baseAtStart = memoSavedAtRef.current;
    const r = await apiGetMemos(session, baseAtStart);
    if (uidRef.current !== uid || sessionRef.current !== session) return;
    if (r.status === 304) return;
    if (r.status === 401) {
      resetToIdle();
      return;
    }
    if (r.status !== 200 || !r.json) return;
    if (memoConflictCloudSavedAtRef.current || memoInFlightRef.current) return;
    if (memoSavedAtRef.current !== baseAtStart) return; // 期间本地已保存出新版本，忽略过期响应
    const cloudTexts = normalizeMemoTexts(r.json.texts);
    const cloudSavedAt = r.json.savedAt || "";
    const localTexts = memoTextsRef.current;
    if (memoDirtyRef.current) {
      if (sameMemoTexts(localTexts, cloudTexts)) {
        // 本地与云端内容一致：采纳云端版本并清 dirty
        memoTextsRef.current = cloudTexts;
        setMemoTexts(cloudTexts);
        memoSavedAtRef.current = cloudSavedAt;
        updateMemoDirty(false);
        updateMemoSaveState("saved");
        updateMemoError("");
        writeMemoCache(uid, cloudTexts, cloudSavedAt, false);
        return;
      }
      if (cloudSavedAt && cloudSavedAt !== baseAtStart) {
        memoConflictCloudSavedAtRef.current = cloudSavedAt;
        updateMemoSaveState("conflict");
        updateMemoError("");
        return;
      }
      // 云端仍是我们已知的基线版本（或尚无数据）：保留本地未保存文本
      return;
    }
    // 本地干净：直接采纳云端（含首次加载/空对象）
    const changed = cloudSavedAt !== memoSavedAtRef.current || !sameMemoTexts(localTexts, cloudTexts);
    if (changed) {
      memoTextsRef.current = cloudTexts;
      setMemoTexts(cloudTexts);
      memoSavedAtRef.current = cloudSavedAt;
      updateMemoDirty(false);
      updateMemoSaveState("saved");
      updateMemoError("");
      writeMemoCache(uid, cloudTexts, cloudSavedAt, false);
    }
  }, [resetToIdle, updateMemoDirty, updateMemoSaveState, updateMemoError]);

  /* ---------- 备忘录快速通道：写（自动保存，唯一文本 PUT 入口） ---------- */
  const flushMemo = useCallback(async () => {
    clearMemoTimers();
    if (!sessionRef.current || !uidRef.current) return { ok: false, error: "尚未登录" };
    if (memoConflictCloudSavedAtRef.current) return { ok: false, conflict: true };
    if (!memoDirtyRef.current) return { ok: true, skipped: true };
    if (memoInFlightRef.current) return { ok: true, skipped: true };
    const uid = uidRef.current;
    const session = sessionRef.current;
    memoInFlightRef.current = true;
    let result = { ok: false };
    try {
      while (sessionRef.current === session && uidRef.current === uid && !memoConflictCloudSavedAtRef.current) {
        if (!memoDirtyRef.current) { result = { ok: true, skipped: true }; break; }
        const snapshot = memoTextsRef.current;
        const base = memoSavedAtRef.current;
        updateMemoSaveState("saving");
        updateMemoError("");
        const r = await apiPutMemos(session, snapshot, base);
        if (sessionRef.current !== session || uidRef.current !== uid) {
          result = { ok: false, error: "会话已变更" };
          break;
        }
        if (r.status === 200) {
          const savedAtNext = (r.json && r.json.savedAt) || "";
          memoSavedAtRef.current = savedAtNext;
          if (memoTextsRef.current === snapshot) {
            updateMemoDirty(false);
            updateMemoSaveState("saved");
            writeMemoCache(uid, snapshot, savedAtNext, false);
            result = { ok: true, savedAt: savedAtNext };
          } else {
            // 保存期间又输入了新文本：继续循环保存最新版本
            updateMemoDirty(true);
            updateMemoSaveState("pending");
            writeMemoCache(uid, memoTextsRef.current, savedAtNext, true);
            result = { ok: true, savedAt: savedAtNext, pending: true };
          }
          if (result.ok && !result.pending) break;
          continue;
        }
        if (r.status === 409) {
          memoConflictCloudSavedAtRef.current = (r.json && r.json.savedAt) || "";
          updateMemoDirty(true);
          updateMemoSaveState("conflict");
          updateMemoError("");
          result = { ok: false, conflict: true, cloudSavedAt: memoConflictCloudSavedAtRef.current };
          break;
        }
        if (r.status === 401) {
          result = { ok: false, error: "登录已过期，请重新登录" };
          resetToIdle();
          break;
        }
        if (r.status === 413) {
          const msg = "备忘录内容过大（上限 1MB / 单条约 10000 字），请精简后重试";
          updateMemoError(msg);
          updateMemoSaveState("error");
          result = { ok: false, error: msg };
          break;
        }
        const msg = r.status === 0 ? "网络异常，备忘录暂未同步" : `备忘录保存失败 (HTTP ${r.status})`;
        updateMemoError(msg);
        updateMemoSaveState("error");
        result = { ok: false, error: msg };
        break;
      }
    } finally {
      memoInFlightRef.current = false;
    }
    return result;
  }, [clearMemoTimers, resetToIdle, updateMemoSaveState, updateMemoDirty, updateMemoError]);

  const scheduleMemoSave = useCallback(() => {
    if (memoTimerRef.current) clearTimeout(memoTimerRef.current);
    memoTimerRef.current = setTimeout(() => {
      memoTimerRef.current = null;
      if (memoMaxTimerRef.current) { clearTimeout(memoMaxTimerRef.current); memoMaxTimerRef.current = null; }
      flushMemo();
    }, MEMO_SAVE_DEBOUNCE);
    if (!memoMaxTimerRef.current) {
      memoMaxTimerRef.current = setTimeout(() => {
        memoMaxTimerRef.current = null;
        if (memoTimerRef.current) { clearTimeout(memoTimerRef.current); memoTimerRef.current = null; }
        flushMemo();
      }, MEMO_SAVE_MAX_WAIT);
    }
  }, [flushMemo]);

  const updateMemoText = useCallback((id, text) => {
    if (!sessionRef.current || !id) return;
    const value = typeof text === "string" ? text.slice(0, MEMO_TEXT_MAX) : "";
    const prev = memoTextsRef.current;
    if ((prev[id] || "") === value) return;
    const next = { ...prev, [id]: value };
    memoTextsRef.current = next;
    setMemoTexts(next);
    updateMemoDirty(true);
    writeMemoCache(uidRef.current, next, memoSavedAtRef.current, true);
    if (memoSaveStateRef.current !== "conflict") {
      updateMemoSaveState("pending");
      updateMemoError("");
      scheduleMemoSave();
    }
  }, [scheduleMemoSave, updateMemoDirty, updateMemoSaveState, updateMemoError]);

  const resolveMemoConflictLocal = useCallback(async () => {
    const cloudSavedAt = memoConflictCloudSavedAtRef.current;
    if (cloudSavedAt) memoSavedAtRef.current = cloudSavedAt; // 借用云端当前版本作为乐观锁基线
    memoConflictCloudSavedAtRef.current = "";
    updateMemoDirty(true);
    updateMemoSaveState("pending");
    updateMemoError("");
    return flushMemo();
  }, [flushMemo, updateMemoDirty, updateMemoSaveState, updateMemoError]);

  const resolveMemoConflictCloud = useCallback(async () => {
    if (!sessionRef.current || !uidRef.current) return { ok: false, error: "尚未登录" };
    clearMemoTimers();
    const uid = uidRef.current;
    const session = sessionRef.current;
    const r = await apiGetMemos(session);
    if (sessionRef.current !== session || uidRef.current !== uid) return { ok: false, error: "会话已变更" };
    if (r.status === 401) {
      resetToIdle();
      return { ok: false, error: "登录已过期，请重新登录" };
    }
    if (r.status !== 200 || !r.json) return { ok: false, error: "拉取云端备忘录失败" };
    const texts = normalizeMemoTexts(r.json.texts);
    const cloudSavedAt = r.json.savedAt || "";
    memoTextsRef.current = texts;
    setMemoTexts(texts);
    memoSavedAtRef.current = cloudSavedAt;
    memoConflictCloudSavedAtRef.current = "";
    updateMemoDirty(false);
    updateMemoSaveState("saved");
    updateMemoError("");
    writeMemoCache(uid, texts, cloudSavedAt, false);
    return { ok: true };
  }, [clearMemoTimers, resetToIdle, updateMemoDirty, updateMemoSaveState, updateMemoError]);

  /** 恢复备份中的备忘录文本：整份替换本地文本并进入自动保存（云端冲突仍由 409 保护） */
  const replaceMemoTexts = useCallback((texts) => {
    if (!uidRef.current) return;
    const next = normalizeMemoTexts(texts);
    memoTextsRef.current = next;
    setMemoTexts(next);
    memoConflictCloudSavedAtRef.current = "";
    updateMemoDirty(true);
    updateMemoSaveState("pending");
    updateMemoError("");
    writeMemoCache(uidRef.current, next, memoSavedAtRef.current, true);
    scheduleMemoSave();
  }, [scheduleMemoSave, updateMemoDirty, updateMemoSaveState, updateMemoError]);

  /* 备忘录缓存按 uid 切换：加载对应账号缓存，无缓存时异步尝试 IndexedDB */
  useEffect(() => {
    clearMemoTimers();
    memoInFlightRef.current = false;
    memoConflictCloudSavedAtRef.current = "";
    memoCacheReadyForRef.current = "";
    if (!uid) {
      clearMemoState();
      setMemoCacheLoaded(true);
      return;
    }
    let alive = true;
    const local = readMemoCacheLocal(uid);
    if (local) {
      applyMemoCache(local);
      memoCacheReadyForRef.current = uid;
      setMemoCacheLoaded(true);
      return;
    }
    clearMemoState();
    setMemoCacheLoaded(false);
    readMemoCacheAny(uid).then((cached) => {
      if (!alive || uidRef.current !== uid) return;
      // 异步读取期间用户可能已经开始输入：已有本地文本/正在保存时不要用旧的 IndexedDB 记录覆盖
      const untouched = !memoDirtyRef.current && !memoSavedAtRef.current && !memoInFlightRef.current && !Object.keys(memoTextsRef.current).length;
      if (cached && untouched) applyMemoCache(cached);
      memoCacheReadyForRef.current = uid;
      setMemoCacheLoaded(true);
    });
    return () => { alive = false; };
  }, [uid, clearMemoTimers, clearMemoState, applyMemoCache]);

  /* 备忘录读取：页面可见且存在备忘录卡片时，每次加载/刷新只查一次（后台标签页等可见后再查） */
  const memoIdsKey = useMemo(
    () => (data?.memoWidgets || []).map((w) => w.id).sort().join("|"),
    [data?.memoWidgets]
  );
  useEffect(() => {
    if (!uid || !session || !memoIdsKey || !memoCacheLoaded) return;
    if (memoCacheReadyForRef.current !== uid) return;
    let active = true;
    const run = () => {
      if (!active) return;
      if (document.visibilityState !== "visible") return;
      active = false;
      fetchMemos();
    };
    if (document.visibilityState === "visible") {
      run();
      return () => { active = false; };
    }
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onVis);
      run();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [uid, session, memoIdsKey, memoCacheLoaded, fetchMemos]);

  /* 本地缓存里若有未保存的备忘录文本：联网且页面可见后自动重试保存（服务端 409 会拦截冲突） */
  useEffect(() => {
    if (!uid || !session || !memoCacheLoaded) return;
    if (!memoDirtyRef.current || memoConflictCloudSavedAtRef.current) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    let active = true;
    const run = () => {
      if (!active || document.visibilityState !== "visible") return;
      if (!memoDirtyRef.current || memoConflictCloudSavedAtRef.current) return;
      active = false;
      scheduleMemoSave();
    };
    if (document.visibilityState === "visible") run();
    else {
      const onVis = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", onVis);
        run();
      };
      document.addEventListener("visibilitychange", onVis);
      return () => { active = false; document.removeEventListener("visibilitychange", onVis); };
    }
    return () => { active = false; };
  }, [uid, session, memoCacheLoaded, scheduleMemoSave]);

  /* 关页瞬间：备忘录文本 keepalive 兜底（主数据不自动上传） */
  useEffect(() => {
    const flushMemoOnHide = () => {
      if (!memoDirtyRef.current || memoConflictCloudSavedAtRef.current || !sessionRef.current || !uidRef.current) return;
      if (memoInFlightRef.current) return; // 已有在途请求，交给它在页关闭前尽力完成
      clearMemoTimers();
      const uid = uidRef.current;
      const session = sessionRef.current;
      const snapshot = memoTextsRef.current;
      try {
        const body = JSON.stringify({ texts: snapshot });
        const keepalive = new Blob([body]).size <= 60000;
        fetch(CLOUD_SYNC.url + "/api/memos", {
          method: "PUT",
          keepalive,
          headers: {
            Authorization: `Bearer ${session}`,
            "Content-Type": "application/json",
            "X-Base-SavedAt": memoSavedAtRef.current,
          },
          body,
        })
          .then(async (r) => {
            if (!r.ok) return;
            let j = null;
            try { j = await r.json(); } catch { /* 非 JSON 响应 */ }
            if (!j || !j.savedAt) return;
            if (uidRef.current !== uid || sessionRef.current !== session) return;
            memoSavedAtRef.current = j.savedAt;
            if (memoTextsRef.current === snapshot) {
              updateMemoDirty(false);
              updateMemoSaveState("saved");
              writeMemoCache(uid, snapshot, j.savedAt, false);
            } else {
              writeMemoCache(uid, memoTextsRef.current, j.savedAt, true);
            }
          })
          .catch(() => { /* 卸载期尽力而为 */ });
      } catch { /* 卸载期尽力而为 */ }
    };
    window.addEventListener("pagehide", flushMemoOnHide);
    return () => window.removeEventListener("pagehide", flushMemoOnHide);
  }, [clearMemoTimers, updateMemoDirty, updateMemoSaveState]);

  /* 网络恢复时重试备忘录未保存文本（事件驱动，不做周期轮询） */
  useEffect(() => {
    const onOnline = () => {
      if (!memoDirtyRef.current || memoConflictCloudSavedAtRef.current) return;
      if (memoInFlightRef.current || memoTimerRef.current) return;
      flushMemo();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [flushMemo]);

  /* 页面卸载时清理备忘录计时器（文本已写本地缓存，pagehide 另做 keepalive 兜底） */
  useEffect(() => () => clearMemoTimers(), [clearMemoTimers]);

  /* 同浏览器多标签页：主数据手动上传成功后，未编辑的标签页即时采纳（备忘录不广播） */
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    let ch;
    try { ch = new BroadcastChannel(SYNC_CHANNEL); } catch { return; }
    ch.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.uid !== uidRef.current) return;
      if (msg.type === "sync") {
        if (dirtyRef.current || saveStateRef.current === "conflict") return;
        const d = msg.data && Array.isArray(msg.data.folders) ? ensureShape(msg.data) : null;
        if (!d) return;
        dataRef.current = d;
        setData(d);
        writeMainCache(msg.uid, d, msg.savedAt || "", false);
        baseSavedAtRef.current = msg.savedAt || baseSavedAtRef.current;
        setSavedAt(baseSavedAtRef.current);
        updateDirty(false);
        updateSaveState("saved");
        setError("");
        return;
      }
    };
    return () => ch.close();
  }, [updateDirty, updateSaveState]);

  /* 启动恢复：只用本地缓存；仅本地无任何缓存且有会话时兜底 GET 一次主数据 */
  useEffect(() => {
    if (!sessionRef.current) return;
    let alive = true;
    const uid = uidRef.current;
    const session = sessionRef.current;
    const stale = () => !alive || sessionRef.current !== session || uidRef.current !== uid;
    (async () => {
      const cachedLocal = cachedBoot.current;
      if (cachedLocal) {
        applyMainCache(cachedLocal);
        setStatus("ready");
        return;
      }
      const cachedAny = await readMainCacheAny(uid);
      if (stale()) return;
      if (cachedAny) {
        cachedBoot.current = cachedAny;
        applyMainCache(cachedAny);
        setStatus("ready");
        return;
      }
      const r = await apiGetData(session);
      if (stale()) return;
      if (r.status === 401) {
        resetToIdle();
        return;
      }
      if (r.status === 200) {
        const cloud = r.json && r.json.data;
        const cloudSavedAt = (r.json && r.json.savedAt) || "";
        if (cloud) {
          const shaped = ensureShape(cloud);
          applyMainCache({ savedAt: cloudSavedAt, dirty: false, data: shaped });
          writeMainCache(uid, shaped, cloudSavedAt, false);
        } else {
          const fresh = defaultData();
          applyMainCache({ savedAt: "", dirty: true, data: fresh });
          writeMainCache(uid, fresh, "", true);
        }
        setStatus("ready");
        return;
      }
      setError(r.status === 0 ? "无法连接云端，请检查网络后重试" : `云端异常 (HTTP ${r.status})，请稍后重试`);
      setStatus("error");
    })();
    return () => { alive = false; };
  }, [applyMainCache, resetToIdle]);

  /** 所有主数据修改经此入口：只改本地与缓存并标记未上传，不自动发网络请求 */
  const mutate = useCallback((fn, opts = {}) => { // eslint-disable-line no-unused-vars
    if (!sessionRef.current) return;
    updateDirty(true);
    oversizeRef.current = false;
    setOversize(false);
    if (saveStateRef.current !== "conflict" && saveStateRef.current !== "saving") updateSaveState("dirty");
    if (saveStateRef.current !== "conflict") setError("");
    setData((prev) => {
      const next = fn(prev);
      dataRef.current = next;
      writeMainCache(uidRef.current, next, baseSavedAtRef.current, true);
      return next;
    });
  }, [updateDirty, updateSaveState]);

  /* ---------- 登录 / 注册 / 手动拉取 / 退出 ---------- */
  /* 登录：挑战应答式。挑战/登录遇到网络级失败（超时/黑洞，iOS 第三方浏览器直连云边缘时常见）
     会整体换新挑战重试一次（旧挑战可能已被服务端消费，不能复用）；400/401 等确定性结果不重试。
     主数据完全手动：不自动上传本地修改；本地 dirty 与云端不同则保留本地并提示。 */
  const login = useCallback(async (id, password) => {
    const useCloudClean = (shaped, cloudSavedAt) => {
      dataRef.current = shaped;
      setData(shaped);
      writeMainCache(id, shaped, cloudSavedAt, false);
      baseSavedAtRef.current = cloudSavedAt;
      setSavedAt(cloudSavedAt);
      conflictCloudSavedAtRef.current = "";
      updateDirty(false);
      updateSaveState("saved");
      setError("");
    };
    const useLocalDirty = (cached, conflictCloudSavedAt) => {
      dataRef.current = cached.data;
      setData(cached.data);
      baseSavedAtRef.current = cached.savedAt || "";
      setSavedAt(cached.savedAt || "");
      updateDirty(true);
      if (conflictCloudSavedAt) {
        conflictCloudSavedAtRef.current = conflictCloudSavedAt;
        updateSaveState("conflict");
        setError("云端有其他设备的更新，且本地有未上传修改；请选择以本地覆盖或从云端恢复");
      } else {
        conflictCloudSavedAtRef.current = "";
        updateSaveState("dirty");
        setError("");
      }
    };
    const attemptOnce = async () => {
      const c = await apiPost("/api/challenge", { uid: id });
      if (c.status === 400) return { ok: false, code: "bad-id" }; // uid 格式非法（服务端白名单校验）
      if (c.status !== 200 || !c.json || !c.json.challenge) return { ok: false, code: "network" };
      const authKey = await deriveAuthKey(password, c.json.salt, c.json.iter || ITER_DEFAULT);
      const proof = await hmacHex(authKey, c.json.challenge);
      const r = await apiPost("/api/login", { uid: id, challenge: c.json.challenge, proof });
      if (r.status === 401) return { ok: false, code: "bad-login" }; // ID 不存在与密码错误统一提示，防枚举
      if (r.status !== 200 || !r.json || !r.json.session) return { ok: false, code: "network" };
      applyAuth(id, r.json.session);
      const cached = await readMainCacheAny(id);
      const cloud = r.json.data;
      const cloudSavedAt = r.json.savedAt || "";
      const shaped = cloud ? ensureShape(cloud) : null;
      oversizeRef.current = false;
      setOversize(false);
      if (cached) {
        if (cached.dirty) {
          if (shaped && cloudSavedAt !== cached.savedAt) {
            if (JSON.stringify(shaped) === JSON.stringify(cached.data)) {
              useCloudClean(shaped, cloudSavedAt);
            } else {
              useLocalDirty(cached, cloudSavedAt);
            }
          } else {
            useLocalDirty(cached, "");
          }
        } else if (shaped) {
          useCloudClean(shaped, cloudSavedAt);
        } else {
          // 本地缓存干净但云端无数据：保留本地数据并标记未上传，等待手动上传
          dataRef.current = cached.data;
          setData(cached.data);
          baseSavedAtRef.current = cached.savedAt || "";
          setSavedAt(cached.savedAt || "");
          writeMainCache(id, cached.data, cached.savedAt || "", true);
          conflictCloudSavedAtRef.current = "";
          updateDirty(true);
          updateSaveState("dirty");
          setError("");
        }
      } else if (shaped) {
        useCloudClean(shaped, cloudSavedAt);
      } else {
        const fresh = defaultData();
        dataRef.current = fresh;
        setData(fresh);
        writeMainCache(id, fresh, "", true);
        baseSavedAtRef.current = "";
        setSavedAt("");
        conflictCloudSavedAtRef.current = "";
        updateDirty(true);
        updateSaveState("dirty");
        setError("");
      }
      setStatus("ready");
      return { ok: true };
    };
    const first = await attemptOnce();
    if (first.ok || first.code === "bad-id" || first.code === "bad-login") return first;
    const second = await attemptOnce(); // 网络级失败：换新挑战整体重试一次
    return second.ok || second.code !== "network" ? second : { ok: false, code: "network" };
  }, [applyAuth, updateDirty, updateSaveState]);

  /* 注册：派生 authKey 提交，随后只写本地默认数据并标记未上传；不自动 PUT */
  const register = useCallback(async (id, password) => {
    const salt = randomHex(16);
    const authKey = await deriveAuthKey(password, salt, ITER_DEFAULT);
    const r = await apiPost("/api/register", { uid: id, salt, authKey, iter: ITER_DEFAULT });
    if (r.status === 409) return { ok: false, code: "exists" };
    if (r.status !== 200 || !r.json || !r.json.session) {
      return { ok: false, code: r.status === 400 && r.json && r.json.error ? "bad-id" : "network" };
    }
    applyAuth(id, r.json.session);
    const fresh = defaultData();
    dataRef.current = fresh;
    setData(fresh);
    writeMainCache(id, fresh, "", true);
    baseSavedAtRef.current = "";
    setSavedAt("");
    conflictCloudSavedAtRef.current = "";
    updateDirty(true);
    updateSaveState("dirty");
    setError("");
    setStatus("ready");
    return { ok: true };
  }, [applyAuth, updateDirty, updateSaveState]);

  /* 手动从云端重新拉取（调用方负责在本地 dirty 时先确认） */
  const reload = useCallback(async () => {
    if (!sessionRef.current) return { ok: false, error: "尚未登录" };
    if (uploadInFlightRef.current) return { ok: false, error: "正在上传，请稍候" };
    setStatus("loading");
    setError("");
    const r = await adoptCloud();
    if (r.ok) {
      setStatus("ready");
      return r;
    }
    setStatus(dataRef.current ? "ready" : "error");
    setError(r.error || "网络异常，请稍后重试");
    return { ok: false, error: r.error || "网络异常，请稍后重试" };
  }, [adoptCloud]);

  /** 退出登录：主数据完全手动，不自动上传；缓存按 uid 保留（界面在有未上传修改时先确认） */
  const logout = useCallback(async () => {
    clearAuth();
    resetToIdle();
    try { sessionStorage.removeItem("gatePrefillUid"); } catch { /* 无痕模式等 */ }
    return { ok: true };
  }, [clearAuth, resetToIdle]);

  /** 恢复备份（主数据整份替换，只落本地；不自动上传）。旧备份无 memoWidgets 时保留现有备忘录卡片 */
  const replaceAll = useCallback(async (imported, opts = {}) => {
    if (!sessionRef.current) return { ok: false, error: "尚未登录" };
    const raw = typeof imported === "string" ? safeParse(imported) : imported;
    if (!raw || typeof raw !== "object") return { ok: false, error: "数据格式无法识别" };
    const hasMemoWidgets = Array.isArray(raw.memoWidgets);
    const d = ensureShape(raw);
    if (!hasMemoWidgets) d.memoWidgets = dataRef.current?.memoWidgets ? [...dataRef.current.memoWidgets] : [];
    dataRef.current = d;
    setData(d);
    writeMainCache(uidRef.current, d, baseSavedAtRef.current, true);
    conflictCloudSavedAtRef.current = "";
    oversizeRef.current = false;
    setOversize(false);
    updateDirty(true);
    updateSaveState("dirty");
    setError("");
    if (opts.memoTexts !== undefined) replaceMemoTexts(opts.memoTexts);
    return { ok: true, uploaded: false, localOnly: true };
  }, [replaceMemoTexts, updateDirty, updateSaveState]);

  /** 导入浏览器书签/HTML 书签树：追加为新分组；只落本地，手动上传 */
  const importBookmarks = useCallback(async (tree) => {
    if (!sessionRef.current) return { ok: false, error: "尚未登录" };
    const total = countLinks(tree);
    if (!total) return { ok: false, error: "没有可导入的书签" };
    const sink = { skipped: 0 };
    mutate(mergeImportedTree(tree, sink));
    return { ok: true, count: total - sink.skipped, skipped: sink.skipped, uploaded: false };
  }, [mutate]);

  /* ---------- 删除撤销：删除前快照整份数据，6s 内可一键恢复 ---------- */
  const [undoInfo, setUndoInfo] = useState(null); // {label, snapshot, until}
  const undoTimer = useRef(null);
  const removeWithUndo = useCallback((label, doRemove) => {
    const snapshot = dataRef.current;
    doRemove();
    if (undoTimer.current) clearTimeout(undoTimer.current);
    const info = { label, snapshot, until: Date.now() + 6000 };
    setUndoInfo(info);
    undoTimer.current = setTimeout(() => setUndoInfo(null), 6000);
  }, []);
  const undoRemove = useCallback(() => {
    setUndoInfo((info) => {
      if (info && info.until > Date.now() && info.snapshot) mutate(() => info.snapshot);
      return null;
    });
  }, [mutate]);
  const dismissUndo = useCallback(() => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setUndoInfo(null);
  }, []);

  /* ---------- CRUD ---------- */
  const addItem = useCallback((folderId, item) => {
    const id = item.id || genId("b");
    mutate((d) => addChildToFolder(d, folderId, { id, dateAdded: Date.now(), ...item }));
    return id;
  }, [mutate]);
  /** 批量收录：一次 mutate 只触发一次缓存保存；返回与 items 对应的 id 数组（无标题的条目可稍后补名） */
  const addItems = useCallback((folderId, items) => {
    const ids = [];
    mutate((d) => items.reduce((acc, it) => {
      const id = it.id || genId("b");
      ids.push(id);
      return addChildToFolder(acc, folderId, { id, dateAdded: Date.now(), ...it });
    }, d));
    return ids;
  }, [mutate]);
  const addFolder = useCallback((parentOrTitle, maybeTitle) => {
    if (maybeTitle !== undefined) return mutate((d) => addChildToFolder(d, parentOrTitle, { id: genId("f"), title: maybeTitle, children: [] }));
    return mutate((d) => ({ ...d, folders: [...d.folders, { id: genId("f"), title: parentOrTitle, children: [] }] }));
  }, [mutate]);
  const renameNode = useCallback((id, title) => mutate((d) => updateItem(d, id, { title })), [mutate]);
  const updateNode = useCallback((id, patch) => mutate((d) => updateItem(d, id, patch)), [mutate]);
  const removeNode = useCallback((id) => removeWithUndo("已删除分组或书签", () => mutate((d) => removeItem(d, id))), [mutate, removeWithUndo]);
  const reorderNode = useCallback((id, newIndex) => mutate((d) => reorderItem(d, id, newIndex)), [mutate]);
  const moveNodesTo = useCallback((ids, folderId) => mutate((d) => moveToFolderSvc(d, ids, folderId)), [mutate]);
  const moveNode = useCallback((id, folderId, index) => mutate((d) => moveNodeSvc(d, id, folderId, index)), [mutate]);
  const addIframe = useCallback((widget) => mutate((d) => ({ ...d, iframeWidgets: [...(d.iframeWidgets || []), { id: genId("iw"), ...widget }] })), [mutate]);
  const removeIframe = useCallback((id) => removeWithUndo("已删除小部件", () => mutate((d) => ({ ...d, iframeWidgets: (d.iframeWidgets || []).filter((w) => w.id !== id) }))), [mutate, removeWithUndo]);
  const updateIframe = useCallback((id, patch) => mutate((d) => ({ ...d, iframeWidgets: (d.iframeWidgets || []).map((w) => (w.id === id ? { ...w, ...patch } : w)) })), [mutate]);
  const addTodo = useCallback((widget) => mutate((d) => ({ ...d, todoWidgets: [...(d.todoWidgets || []), { id: genId("td"), items: [], tone: "paper", ...widget }] })), [mutate]);
  const removeTodo = useCallback((id) => removeWithUndo("已删除待办清单", () => mutate((d) => ({ ...d, todoWidgets: (d.todoWidgets || []).filter((w) => w.id !== id) }))), [mutate, removeWithUndo]);
  const updateTodo = useCallback((id, patch) => mutate((d) => ({ ...d, todoWidgets: (d.todoWidgets || []).map((w) => (w.id === id ? { ...w, ...patch } : w)) })), [mutate]);
  const addHistory = useCallback((widget) => mutate((d) => ({ ...d, historyWidgets: [...(d.historyWidgets || []), { id: genId("wh"), ...widget }] })), [mutate]);
  const removeHistory = useCallback((id) => removeWithUndo("已删除小部件", () => mutate((d) => ({ ...d, historyWidgets: (d.historyWidgets || []).filter((w) => w.id !== id) }))), [mutate, removeWithUndo]);
  const updateHistory = useCallback((id, patch) => mutate((d) => ({ ...d, historyWidgets: (d.historyWidgets || []).map((w) => (w.id === id ? { ...w, ...patch } : w)) })), [mutate]);
  const addMemo = useCallback((widget = {}) => {
    const id = widget.id || genId("mm");
    mutate((d) => ({
      ...d,
      memoWidgets: [...(d.memoWidgets || []), { id, ...widget }],
    }));
    return id;
  }, [mutate]);
  const removeMemo = useCallback((id) => removeWithUndo("已删除备忘录", () => mutate((d) => ({ ...d, memoWidgets: (d.memoWidgets || []).filter((w) => w.id !== id) }))), [mutate, removeWithUndo]);
  const updateMemo = useCallback((id, patch) => mutate((d) => ({ ...d, memoWidgets: (d.memoWidgets || []).map((w) => (w.id === id ? { ...w, ...patch } : w)) })), [mutate]);
  /** 布局拖拽/卡片显隐等修改同样只写本地缓存，等待手动上传 */
  const setLayout = useCallback((layout) => mutate((d) => ({ ...d, layout })), [mutate]);
  const setSettings = useCallback((patch) => mutate((d) => ({ ...d, settings: { ...SETTINGS_DEFAULTS, ...d.settings, ...patch } })), [mutate]);

  /** 上传自定义页面背景：图片进 R2（只保留最后一张），主数据只记版本号；成功后本机缓存新图 */
  const uploadBackground = useCallback(async (file) => {
    if (!sessionRef.current || !uidRef.current) return { ok: false, error: "尚未登录" };
    const session = sessionRef.current;
    const uid = uidRef.current;
    let blob;
    try {
      blob = await fileToBackgroundBlob(file);
    } catch (e) {
      const code = e && e.message;
      const error =
        code === "not-image" ? "请选择图片文件" :
        code === "too-large" ? "图片过大（原图需小于 20MB，压缩后需小于 8MB）" :
        code === "decode" ? "图片读取失败，请换一张图片" :
        code === "encode" ? "图片处理失败，请换一张图片" :
        code === "empty" ? "图片为空" :
        "背景处理失败";
      return { ok: false, error };
    }
    const r = await uploadBackgroundImage(session, blob);
    if (sessionRef.current !== session || uidRef.current !== uid) return { ok: false, error: "会话已变更，请重试" };
    if (!r.ok) {
      const error =
        r.status === 401 ? "登录已失效，请重新登录" :
        r.error === "unsupported image type" ? "不支持该图片格式" :
        r.error === "background too large (8MB max)" ? "背景过大（上限 8MB）" :
        r.error || "背景上传失败";
      return { ok: false, error };
    }
    await primeCustomBackground(uid, r.savedAt, blob);
    mutate((d) => ({
      ...d,
      settings: { ...SETTINGS_DEFAULTS, ...d.settings, bgImage: "custom", bgImageVersion: r.savedAt },
    }));
    return { ok: true, savedAt: r.savedAt };
  }, [mutate]);

  /* ---------- 词库（poemLib）：增删改只写本地缓存，手动上传 ---------- */
  const addPoem = useCallback((entry) => mutate((d) => addCustomPoem(d, entry)), [mutate]);
  const updatePoem = useCallback((uuid, patch) => mutate((d) => updatePoemEntry(d, uuid, patch)), [mutate]);
  const removePoem = useCallback((uuid) => removeWithUndo("已删除词条", () => mutate((d) => removeCustomPoem(d, uuid))), [mutate, removeWithUndo]);
  const setPoemHidden = useCallback((uuid, hidden) => mutate((d) => setPoemHiddenSvc(d, uuid, hidden)), [mutate]);

  return {
    uid, session, hasUid, data, status, error, saveState, savedAt, oversize, dirty,
    login, register, reload, saveNow, logout,
    replaceAll, importBookmarks,
    addItem, addItems, addFolder, renameNode, updateNode, removeNode, reorderNode, moveNodesTo, moveNode,
    addIframe, removeIframe, updateIframe,
    addTodo, removeTodo, updateTodo,
    addHistory, removeHistory, updateHistory,
    addMemo, removeMemo, updateMemo,
    memoTexts, memoSaveState, memoError, memoDirty, updateMemoText,
    resolveMemoConflictLocal, resolveMemoConflictCloud, flushMemoNow: flushMemo,
    setLayout, setSettings, uploadBackground,
    addPoem, updatePoem, removePoem, setPoemHidden,
    undoInfo, undoRemove, dismissUndo,
  };
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 云端数据兜底：数组字段缺失/损坏时补默认值；旧字段迁移在读取时一次性处理 */
function ensureShape(d) {
  if (!d || typeof d !== "object") return defaultData();
  const normList = (list) =>
    Array.isArray(list) ? list.filter((x) => x && typeof x === "object") : [];
  const folders = normList(d.folders).map((f) => ({ ...f, children: normList(f.children) }));
  const rawSettings = d.settings && typeof d.settings === "object" ? d.settings : {};
  // 旧版启动校验频率已废弃：归一后不再写回（主数据完全手动同步）
  const { syncFreq: _legacySyncFreq, syncFreqTouched: _legacySyncFreqTouched, ...cleanSettings } = rawSettings;
  const settings = { ...SETTINGS_DEFAULTS, ...cleanSettings };
  if (!Array.isArray(settings.cats)) settings.cats = [...SETTINGS_DEFAULTS.cats];
  if (!Array.isArray(settings.hiddenCards)) settings.hiddenCards = [];
  const rawPoemFont = settings.poemFontSize === "" || settings.poemFontSize == null ? NaN : Number(settings.poemFontSize);
  settings.poemFontSize = Number.isFinite(rawPoemFont)
    ? Math.min(POEM_FONT_SIZE_MAX, Math.max(POEM_FONT_SIZE_MIN, Math.round(rawPoemFont)))
    : POEM_FONT_SIZE_DEFAULT;
  const rawPoemColor = typeof settings.poemColor === "string" ? settings.poemColor.trim() : "";
  const poemColorMatch = rawPoemColor.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (poemColorMatch) {
    let hex = poemColorMatch[1];
    if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
    settings.poemColor = "#" + hex.toLowerCase();
  } else {
    settings.poemColor = defaultPoemColor(settings.theme);
  }
  if (!settings.pageBgLight && settings.pageBg) settings.pageBgLight = settings.pageBg; // 旧字段迁移
  if (settings.openMode !== "newTab" && settings.openMode !== "current") settings.openMode = "current";
  if (!ICON_SIZE_OPTIONS.some((o) => o.value === settings.iconSize)) settings.iconSize = SETTINGS_DEFAULTS.iconSize;
  if (typeof settings.bgImageVersion !== "string") settings.bgImageVersion = "";
  else settings.bgImageVersion = settings.bgImageVersion.trim();
  if (settings.bgImage === "custom") {
    if (!settings.bgImageVersion) settings.bgImage = "";
  } else if (!BACKGROUND_IMAGES.some((b) => b.url === settings.bgImage)) {
    settings.bgImage = "";
  }
  const memoWidgets = normList(d.memoWidgets)
    .filter((w) => typeof w.id === "string" && w.id)
    .map((w) => {
      const { title: _legacyTitle, h, bg, ...rest } = w;
      const out = { ...rest };
      if (h !== null && h !== undefined && h !== "") {
        const n = Number(h);
        if (Number.isFinite(n)) out.h = Math.min(MEMO_HEIGHT_MAX, Math.max(MEMO_HEIGHT_MIN, Math.round(n)));
      }
      if (typeof bg === "string") {
        const m = bg.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
        if (m) {
          let hex = m[1];
          if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
          out.bg = "#" + hex.toLowerCase();
        }
      }
      return out;
    });
  const { quickSites: _legacy, ...rest } = d;
  return {
    ...rest,
    v: d.v || 1,
    folders,
    iframeWidgets: normList(d.iframeWidgets),
    todoWidgets: normList(d.todoWidgets).map((w) => ({
      ...w,
      tone: TODO_TONES.some((t) => t.value === w.tone) ? w.tone : "paper",
    })),
    historyWidgets: normList(d.historyWidgets),
    memoWidgets,
    poemLib: normalizePoemLib(d.poemLib),
    layout: d.layout ?? { v: 2, cols: [[], [], [], [], []] },
    settings,
  };
}

function defaultData() {
  return {
    v: 1,
    folders: [{ id: genId("f"), title: "我的收藏", children: [] }],
    iframeWidgets: [],
    todoWidgets: [],
    historyWidgets: [],
    memoWidgets: [],
    settings: { ...SETTINGS_DEFAULTS, poemColor: defaultPoemColor(SETTINGS_DEFAULTS.theme) },
    poemLib: { ...POEM_LIB_DEFAULTS, edits: {} },
    layout: { v: 2, cols: [[], [], [], [], []] },
  };
}
