/**
 * 本地缓存适配：
 * - localStorage 提供同步快读，页面首帧可立即展示；按 uid 分槽保存。
 * - localStorage 写入失败（配额约 5MB，而云端主数据上限 8MB）时，
 *   删除该 uid 的 localStorage 旧值并写入 IndexedDB（容量更大）；
 *   启动时 localStorage 不存在则从 IndexedDB 异步恢复。
 * - 记录结构由调用方定义；本模块只负责按 uid 存取，不解释业务字段。
 */
const DB_NAME = "poetry-tab-cache";
const DB_VERSION = 1;
const STORES = ["main", "memo"];
const KEY_PREFIX = { main: "pt.cache.", memo: "pt.memo." };
const LEGACY_MAIN_KEY = "pt.cache";

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const store of STORES) {
          if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
      req.onblocked = () => reject(new Error("IndexedDB blocked"));
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

function idbGet(kind, uid) {
  return openDb()
    .then(
      (db) =>
        new Promise((resolve) => {
          try {
            const tx = db.transaction(kind, "readonly");
            const req = tx.objectStore(kind).get(uid);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
          } catch {
            resolve(null);
          }
        })
    )
    .catch(() => null);
}

function idbPut(kind, uid, record) {
  return openDb()
    .then(
      (db) =>
        new Promise((resolve) => {
          try {
            const tx = db.transaction(kind, "readwrite");
            tx.objectStore(kind).put(record, uid);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
          } catch {
            resolve(false);
          }
        })
    )
    .catch(() => false);
}

/** 同步读 localStorage；主数据兼容旧版单槽 pt.cache（仅当 uid 一致时迁移） */
export function readCacheLocal(kind, uid) {
  if (!uid || !KEY_PREFIX[kind]) return null;
  try {
    let raw = localStorage.getItem(KEY_PREFIX[kind] + uid);
    if (!raw && kind === "main") {
      const legacyRaw = localStorage.getItem(LEGACY_MAIN_KEY);
      if (legacyRaw) {
        let legacy = null;
        try {
          legacy = JSON.parse(legacyRaw);
        } catch { /* 旧缓存损坏则忽略 */ }
        if (legacy && legacy.uid === uid && legacy.data) {
          try {
            localStorage.setItem(KEY_PREFIX.main + uid, legacyRaw);
            localStorage.removeItem(LEGACY_MAIN_KEY);
          } catch { /* 迁移写失败时仍使用旧单槽记录，不丢数据 */ }
          raw = legacyRaw;
        }
      }
    }
    if (!raw) return null;
    const rec = JSON.parse(raw);
    return rec && typeof rec === "object" ? rec : null;
  } catch {
    return null;
  }
}

/** 写缓存：localStorage 失败则改落 IndexedDB（不抛错） */
export function writeCache(kind, uid, record) {
  if (!uid || !KEY_PREFIX[kind]) return Promise.resolve(false);
  let ok = false;
  try {
    localStorage.setItem(KEY_PREFIX[kind] + uid, JSON.stringify(record));
    if (kind === "main") {
      try { localStorage.removeItem(LEGACY_MAIN_KEY); } catch { /* 无痕模式等 */ }
    }
    ok = true;
  } catch {
    // 配额不足：删掉 localStorage 里可能过期的旧值，启动时才能正确走 IndexedDB
    try { localStorage.removeItem(KEY_PREFIX[kind] + uid); } catch { /* ignore */ }
  }
  if (ok) return Promise.resolve(true);
  return idbPut(kind, uid, record);
}

/** 异步从 IndexedDB 读（仅在 localStorage 缺失时调用） */
export function readCacheIdb(kind, uid) {
  if (!uid || !KEY_PREFIX[kind]) return Promise.resolve(null);
  return idbGet(kind, uid);
}
