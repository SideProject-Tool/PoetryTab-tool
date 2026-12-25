import { CLOUD_SYNC } from "./constants";

/*
 * 页面背景图片的本地缓存与自定义背景上传。
 * - 内置 Unsplash 背景：Cache Storage 按完整 URL 缓存，刷新不再请求网络；
 * - 自定义背景：图片存 Worker R2（每个账号只保留最后一张），主数据只记版本号；
 *   客户端按 uid+版本缓存，版本未变化时刷新页面不请求网络，新浏览器首次才下载。
 */
const BG_CACHE_NAME = "pt-bg-images-v1";
const CUSTOM_CACHE_PREFIX = `${CLOUD_SYNC.url}/__bg-cache/`;
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_EDGE = 1920;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function cacheKeyForCustom(uid, version) {
  return `${CUSTOM_CACHE_PREFIX}${encodeURIComponent(uid)}/${encodeURIComponent(version)}`;
}

async function openBgCache() {
  if (typeof caches === "undefined") return null;
  try {
    return await caches.open(BG_CACHE_NAME);
  } catch {
    return null;
  }
}

async function blobUrlFromResponse(response) {
  try {
    return URL.createObjectURL(await response.blob());
  } catch {
    return "";
  }
}

async function pruneCustomCache(cache, uid, keepKey) {
  const prefix = `${CUSTOM_CACHE_PREFIX}${encodeURIComponent(uid)}/`;
  try {
    const keys = await cache.keys();
    await Promise.all(
      keys
        .filter((req) => req.url.startsWith(prefix) && req.url !== keepKey)
        .map((req) => cache.delete(req))
    );
  } catch { /* 清理失败不影响当前图片使用 */ }
}

/** 内置背景：Cache Storage 命中直接返回 Blob URL；未命中才下载并写入缓存 */
export async function cachedBackgroundUrl(url, signal) {
  const cache = await openBgCache();
  if (!cache) return "";
  try {
    let res = await cache.match(url);
    if (!res) {
      res = await fetch(url, { mode: "cors", cache: "no-store", signal });
      if (!res.ok) return "";
      const copy = res.clone();
      try {
        await cache.put(url, copy);
      } catch { /* 缓存容量不足时仍可使用本次下载结果 */ }
    }
    return await blobUrlFromResponse(res);
  } catch {
    return "";
  }
}

/** 自定义背景：按 uid+版本先查 Cache Storage；只有未命中且已登录时才下载 */
export async function customBackgroundUrl({ uid, version, session, signal }) {
  if (!uid || !version) return "";
  const cache = await openBgCache();
  const key = cacheKeyForCustom(uid, version);
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return await blobUrlFromResponse(hit);
    } catch { /* 缓存读取失败则走网络 */ }
  }
  if (!session) return "";
  try {
    const res = await fetch(`${CLOUD_SYNC.url}/api/background`, {
      headers: { Authorization: `Bearer ${session}` },
      cache: "no-store",
      signal,
    });
    if (!res.ok || !(res.headers.get("Content-Type") || "").startsWith("image/")) return "";
    if (cache) {
      const copy = res.clone();
      try {
        await cache.put(key, copy);
        await pruneCustomCache(cache, uid, key);
      } catch { /* 缓存写失败仍使用本次下载结果 */ }
    }
    return await blobUrlFromResponse(res);
  } catch {
    return "";
  }
}

/** 上传成功后把本地压缩好的图片写入缓存，并清掉该账号旧版本缓存（只保留最后一张） */
export async function primeCustomBackground(uid, version, blob) {
  if (!uid || !version || !blob) return false;
  const cache = await openBgCache();
  if (!cache) return false;
  const key = cacheKeyForCustom(uid, version);
  try {
    await cache.put(key, new Response(blob, { headers: { "Content-Type": blob.type || "image/webp" } }));
    await pruneCustomCache(cache, uid, key);
    return true;
  } catch {
    return false;
  }
}

/** 本机图片 → 最多 1920px 宽的 WebP/PNG Blob（控制 R2 与本地缓存体积） */
export async function fileToBackgroundBlob(file) {
  const looksImage = file && (file.type.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp|avif|svg)$/i.test(file.name || ""));
  if (!looksImage) throw new Error("not-image");
  if (file.size > MAX_INPUT_BYTES) throw new Error("too-large");
  if (!file.size) throw new Error("empty");

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode"));
      el.src = url;
    });
    const sw = img.naturalWidth || img.width;
    const sh = img.naturalHeight || img.height;
    if (!sw || !sh) throw new Error("decode");
    const scale = Math.min(1, MAX_EDGE / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, w, h);
    const toBlob = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    let out = await toBlob("image/webp", 0.86);
    if (!out) out = await toBlob("image/png");
    if (!out) throw new Error("encode");
    /* 极大/高细节图再降一档质量，仍超 8MB 则让用户换小一点的图片 */
    if (out.size > 4 * 1024 * 1024) {
      const smaller = await toBlob("image/webp", 0.7);
      if (smaller && smaller.size < out.size) out = smaller;
    }
    if (out.size > MAX_OUTPUT_BYTES) throw new Error("too-large");
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 上传自定义背景到 Worker；服务端覆盖同一个 R2 对象，只保留最后一张 */
export async function uploadBackgroundImage(session, blob) {
  if (!session) return { ok: false, error: "尚未登录" };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 60000);
  try {
    const res = await fetch(`${CLOUD_SYNC.url}/api/background`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${session}`,
        "Content-Type": blob.type || "image/webp",
      },
      body: blob,
      cache: "no-store",
      signal: ac.signal,
    });
    let data = null;
    try {
      data = await res.json();
    } catch { /* 非 JSON 响应 */ }
    if (!res.ok || !data || !data.savedAt) {
      return { ok: false, status: res.status, error: (data && data.error) || "背景上传失败" };
    }
    return { ok: true, savedAt: data.savedAt, contentType: data.contentType };
  } catch {
    return { ok: false, status: 0, error: "网络异常，背景上传失败" };
  } finally {
    clearTimeout(timer);
  }
}
