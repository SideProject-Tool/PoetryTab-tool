// Poetry-Tab — 用户体系 + 云同步 + 网页版托管 Worker
// 存储：R2 桶（绑定名 BUCKET）
//   pt/accounts/<uid>.json             账号记录 {v, iter, salt, authKey, createdAt}
//   pt/data/<uid>.json                 最新数据 {savedAt, data}（唯一数据副本，无历史快照）
//   pt/memos/<uid>.json                备忘录文本 {savedAt, texts}（独立版本/ETag，主数据手动同步它自动同步）
//   pt/backgrounds/<uid>.bin           自定义页面背景（只保留最后一张，独立对象；客户端本机缓存）
//   pt/favicons/v7/<domain>.bin        favicon 代理缓存（元数据存 contentType；v7 放宽页面图标解析超时，修复慢站点 data URI 图标）
//   pt/titles/<hash>.json              网页标题代理缓存（30 天）
//   历史快照功能已下线：pt/data/<uid>/snap-*.json 不再写入，且每次成功保存顺手清空遗留键
// 认证（客户端全程不发送明文密码）：
//   注册：客户端 PBKDF2-SHA256(密码, 随机盐, iter) → authKey，连同盐提交，服务器只存派生结果
//   登录：/api/challenge 发放带签名的一次性挑战（含盐与迭代次数）→ 客户端 HMAC-SHA256(authKey, challenge) 应答
//     不存在的 ID 返回确定性伪盐（防账号枚举：响应形状与存在时一致）
//   会话：登录后发放无状态令牌 uid|exp|HMAC(SYNC_TOKEN, uid|exp)，30 天有效
//     GET/PUT /api/data 仅凭会话令牌，uid 从令牌解析，杜绝越权读写
// 并发：数据写入用 R2 条件写（onlyIf etagEquals）做原子 CAS，消除「读版本→比对→写入」竞态
// 缓存：GET /api/data 支持 ETag（savedAt）/ If-None-Match → 304，未变化时零传输
// 网页：/ 与静态资源来自 ./public；带 hash 的静态资产配 immutable 长缓存

const MAX_BODY = 8 * 1024 * 1024; // 8MB
const MEMO_MAX_BODY = 1024 * 1024; // 1MB（备忘录文本对象）
const MEMO_TEXT_MAX = 10000; // 单条备忘录最大字符数（与客户端限制一致）
const BG_MAX_BODY = 8 * 1024 * 1024; // 8MB（自定义背景上传）
const SESSION_TTL = 30 * 24 * 3600; // 30 天（秒）
const CHALLENGE_TTL = 10 * 60; // 挑战有效期（秒）
const ITER_DEFAULT = 600000; // PBKDF2 迭代次数（OWASP 推荐）
const FAVICON_TTL = 30 * 24 * 3600; // favicon 代理缓存有效期（秒）
const FAVICON_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FAVICON_ACCEPT_IMAGE = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
const FAVICON_ACCEPT_HTML = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

const UID_RE = /^[\w\u4e00-\u9fa5-]{2,32}$/u; // 2-32 位：字母数字下划线连字符汉字
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const usedChallenges = new Set(); // 已消费的登录挑战（防重放；per-isolate 尽力而为，挑战本身 10 分钟过期）

/* ===== per-IP 内存限流（per-isolate 尽力而为：Worker 实例可能在节点间漂移、
   内存不共享，生产可再叠加 Cloudflare WAF / Rate Limiting 规则兜底） ===== */
const RL_WINDOW = 60 * 1000;
const RL_BUCKETS = {
  register: { limit: 10, hits: new Map() }, // 注册：10 次/分/IP（写 R2，防滥用刷量）
  auth: { limit: 30, hits: new Map() },     // challenge+login 合计：30 次/分/IP（防账号枚举/爆破）
  favicon: { limit: 600, hits: new Map() }, // favicon 代理：600 次/分/IP（R2 已缓存，命中不回源）
  title: { limit: 120, hits: new Map() },   // 标题代理：120 次/分/IP（收录书签时自动取名）
};
function rateLimited(kind, ip) {
  const now = Date.now();
  const bucket = RL_BUCKETS[kind];
  if (bucket.hits.size > 10000) {
    for (const [k, v] of bucket.hits) if (now >= v.resetAt) bucket.hits.delete(k);
  }
  let v = bucket.hits.get(ip);
  if (!v || now >= v.resetAt) {
    v = { count: 0, resetAt: now + RL_WINDOW };
    bucket.hits.set(ip, v);
  }
  v.count += 1;
  return v.count > bucket.limit;
}

/* CORS：X-Base-SavedAt / If-None-Match 是自定义请求头，必须进白名单，
   否则跨源浏览器环境（本地开发、第三方页面）预检失败 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Base-SavedAt, If-None-Match",
};

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extraHeaders },
  });
}

/* ===== 加密工具（Workers WebCrypto） ===== */
const enc = new TextEncoder();
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function fromHex(h) {
  const a = new Uint8Array(h.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16);
  return a;
}
function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function hmacRaw(keyBuf, msg) {
  const key = await crypto.subtle.importKey("raw", keyBuf, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function hmacHex(secretStr, msg) {
  return hmacRaw(enc.encode(secretStr), msg);
}
/* authKey 以原始字节参与 HMAC（与客户端 deriveBits 输出一致，切勿按文本编码） */
async function hmacAuthKey(authKeyHex, msg) {
  return hmacRaw(fromHex(authKeyHex), msg);
}

/* ===== 会话令牌：uid|exp|签名（无状态） ===== */
async function makeSession(env, uid) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  return `${uid}|${exp}|${await hmacHex(env.SYNC_TOKEN, `${uid}|${exp}`)}`;
}
async function readSession(env, request) {
  const m = (request.headers.get("Authorization") || "").match(/^Bearer (\S+)$/);
  if (!m) return null;
  const parts = m[1].split("|");
  if (parts.length !== 3) return null;
  const [uid, exp, sig] = parts;
  if (!timingSafeEq(sig, await hmacHex(env.SYNC_TOKEN, `${uid}|${exp}`))) return null;
  if (Number(exp) * 1000 < Date.now()) return null;
  return uid;
}

async function readBody(request) {
  // 优先按 Content-Length（字节）拦截，再按字符数兜底（UTF-16 码元数会低估 CJK 字节数）
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readAccount(env, uid) {
  const obj = await env.BUCKET.get(`pt/accounts/${uid}.json`);
  if (!obj) return null;
  try {
    return await obj.json();
  } catch {
    return null;
  }
}

/* ===== 数据读写（含原子 CAS 与快照） ===== */

/* R2 条件写：仅当对象 etag 仍为 expectEtag 时写入（expectEtag=null 表示仅当不存在时创建）。
   预条件不满足返回 null（对象未写入）。R2 put 的 onlyIf 语义与 S3 If-Match/If-None-Match 对齐。 */
async function casPut(env, key, value, expectEtag, customMetadata) {
  const onlyIf = expectEtag === null ? { etagDoesNotMatch: "*" } : { etagEquals: expectEtag };
  const opts = { onlyIf };
  if (customMetadata) opts.customMetadata = customMetadata;
  return env.BUCKET.put(key, value, opts);
}

async function readDataHead(env, uid) {
  // 只取 etag 与 savedAt，不解析 data 本体
  const obj = await env.BUCKET.get(`pt/data/${uid}.json`);
  if (!obj) return null;
  let savedAt = null;
  try {
    const parsed = await obj.json();
    savedAt = parsed && parsed.savedAt;
  } catch { /* 损坏按无版本处理 */ }
  return { etag: obj.etag, savedAt };
}

let lastIssuedSavedAt = ""; // 同 isolate 内保证 savedAt 严格递增（毫秒碰撞会让 ETag 误报 304）。
// 已知边界：跨 isolate 同毫秒写入理论上可能产生重复 savedAt（ETag 碰撞 → 一次陈旧 304）；
// CAS 保证数据不被覆盖，概率极低，记入文档已知边界，不做版本号复杂化
async function writeDataCAS(env, uid, data, prev) {
  // prev: null（云端无数据，仅当不存在时创建）或 readDataHead 的 {etag}
  const savedAt = new Date(Math.max(Date.now(), Date.parse(lastIssuedSavedAt || 0) + 1)).toISOString();
  lastIssuedSavedAt = savedAt;
  const payload = JSON.stringify({ savedAt, data });
  const ok = await casPut(env, `pt/data/${uid}.json`, payload, prev ? prev.etag : null);
  if (!ok) return { conflict: true };
  return { conflict: false, savedAt, payload };
}

/* 备忘录文本独立对象：写入时把 savedAt 写入 R2 customMetadata，
   GET 的 304 判定只读 head 元数据，不下载正文（每次打开标签页都会走到这里） */
const memoKey = (uid) => `pt/memos/${uid}.json`;
async function readMemoHead(env, uid) {
  const key = memoKey(uid);
  const head = await env.BUCKET.head(key);
  if (!head) return null;
  let savedAt = head.customMetadata && head.customMetadata.savedAt;
  if (!savedAt) {
    // 兼容没有元数据的旧/手工对象：退回读取正文
    const obj = await env.BUCKET.get(key);
    if (obj) {
      try { savedAt = (await obj.json()).savedAt; } catch { /* 损坏按无版本处理 */ }
    }
  }
  return { etag: head.etag, savedAt: savedAt || null };
}

/** If-None-Match 命中判定：接受强/弱 ETag（Cloudflare 压缩可能将响应 ETag 规范化为 W/"..."），
    也接受逗号分隔列表与 `*` */
function ifNoneMatchHit(header, savedAt) {
  if (!header || !savedAt) return false;
  const etag = `"${savedAt}"`;
  return header.split(",").some((raw) => {
    const t = raw.trim();
    if (t === "*") return true;
    const tag = t.startsWith("W/") || t.startsWith("w/") ? t.slice(2) : t;
    return tag === etag;
  });
}

async function writeMemoCAS(env, uid, texts, prev) {
  const savedAt = new Date(Math.max(Date.now(), Date.parse(lastIssuedSavedAt || 0) + 1)).toISOString();
  lastIssuedSavedAt = savedAt;
  const payload = JSON.stringify({ savedAt, texts });
  const ok = await casPut(env, memoKey(uid), payload, prev ? prev.etag : null, { savedAt });
  if (!ok) return { conflict: true };
  return { conflict: false, savedAt, payload };
}

/* 历史快照功能已下线：每次成功保存顺手清空该 uid 的遗留快照键，
   存量快照随用户下一次保存自然清零（R2 DELETE 免计费；失败仅记日志，不影响保存结果） */
async function purgeSnaps(env, uid) {
  try {
    const snaps = (await env.BUCKET.list({ prefix: `pt/data/${uid}/snap-` })).objects || [];
    for (const o of snaps) await env.BUCKET.delete(o.key);
  } catch (e) {
    console.error("snap purge failed:", uid, e && e.message);
  }
}

/* ===== API ===== */
async function handleApi(request, env, url) {
  if (url.pathname === "/api/health") {
    return json({ ok: true, time: new Date().toISOString() });
  }

  const p = url.pathname;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  /* 注册：{uid, salt, authKey, iter} → {session}。
     条件写仅当账号不存在时创建，关闭并发同名注册的后写覆盖竞态 */
  if (p === "/api/register" && request.method === "POST") {
    if (rateLimited("register", ip)) return json({ error: "too many requests" }, 429);
    const b = await readBody(request);
    if (!b) return json({ error: "invalid body" }, 400);
    const uid = String(b.uid || "").trim();
    if (!UID_RE.test(uid)) return json({ error: "ID 需 2-32 位（字母/数字/汉字/_/-）" }, 400);
    if (!/^[0-9a-f]{32}$/.test(b.salt || "")) return json({ error: "bad salt" }, 400);
    if (!/^[0-9a-f]{64}$/.test(b.authKey || "")) return json({ error: "bad authKey" }, 400);
    const iter = Number(b.iter) || ITER_DEFAULT;
    if (iter < 100000 || iter > 2000000) return json({ error: "bad iter" }, 400);
    if (await readAccount(env, uid)) return json({ error: "exists" }, 409);
    const account = JSON.stringify({ v: 1, iter, salt: b.salt, authKey: b.authKey, createdAt: new Date().toISOString() });
    const created = await casPut(env, `pt/accounts/${uid}.json`, account, null);
    if (!created) return json({ error: "exists" }, 409); // 并发窗口内被抢注
    return json({ ok: true, session: await makeSession(env, uid) });
  }

  /* 登录第一步：拿挑战（附带该账号的盐与迭代次数）。
     不存在的 ID 返回 HMAC 确定性伪盐，响应形状与存在时一致，外部无法据此枚举账号 */
  if (p === "/api/challenge" && request.method === "POST") {
    if (rateLimited("auth", ip)) return json({ error: "too many requests" }, 429);
    const b = await readBody(request);
    const uid = String((b && b.uid) || "").trim();
    if (!UID_RE.test(uid)) return json({ error: "bad uid" }, 400); // 先过白名单再进 R2 key
    const account = await readAccount(env, uid);
    const ts = Math.floor(Date.now() / 1000);
    const nonce = crypto.getRandomValues(new Uint8Array(8));
    const nonceHex = toHex(nonce);
    const challenge = `${ts}|${nonceHex}|${await hmacHex(env.SYNC_TOKEN, `c|${uid}|${ts}|${nonceHex}`)}`;
    const salt = account ? account.salt : await hmacHex(env.SYNC_TOKEN, `fake-salt|${uid}`);
    return json({ challenge, salt, iter: account ? account.iter : ITER_DEFAULT });
  }

  /* 登录第二步：{uid, challenge, proof} → {session, data}。
     任何失败（账号不存在/盐不匹配/密码错误）一律 401，不泄露账号是否存在 */
  if (p === "/api/login" && request.method === "POST") {
    if (rateLimited("auth", ip)) return json({ error: "too many requests" }, 429);
    const b = await readBody(request);
    if (!b) return json({ error: "invalid body" }, 400);
    const uid = String(b.uid || "").trim();
    if (!UID_RE.test(uid)) return json({ error: "bad uid" }, 400); // 先过白名单再进 R2 key
    const account = await readAccount(env, uid);
    const m = String(b.challenge || "").match(/^(\d+)\|([0-9a-f]{16})\|([0-9a-f]{64})$/);
    if (!m) return json({ error: "bad challenge" }, 400);
    const ts = Number(m[1]);
    const nonce = m[2];
    if (timingSafeEq(m[3], await hmacHex(env.SYNC_TOKEN, `c|${uid}|${ts}|${nonce}`)) === false) {
      return json({ error: "bad challenge" }, 400);
    }
    if (Math.floor(Date.now() / 1000) - ts > CHALLENGE_TTL) return json({ error: "challenge expired" }, 400);
    // 挑战一次性：签发后已消费的直接拒绝（防截获重放；per-isolate 尽力而为，挑战本身 10 分钟过期）
    if (usedChallenges.has(b.challenge)) return json({ error: "bad challenge" }, 400);
    if (!account) return json({ error: "bad proof" }, 401);
    const expected = await hmacAuthKey(account.authKey, b.challenge);
    if (!timingSafeEq(String(b.proof || ""), expected)) return json({ error: "bad proof" }, 401);
    usedChallenges.add(b.challenge);
    if (usedChallenges.size > 50000) usedChallenges.clear(); // 防内存膨胀（挑战 10 分钟后本身过期）
    const obj = await env.BUCKET.get(`pt/data/${uid}.json`);
    let payload = { savedAt: null, data: null };
    if (obj) {
      try { payload = await obj.json(); } catch { /* 数据损坏按空处理，避免 500 锁死登录 */ }
    }
    return json({ ok: true, session: await makeSession(env, uid), savedAt: payload.savedAt, data: payload.data });
  }

  /* 数据读：ETag=savedAt，If-None-Match 命中返回 304（扩展高频开新标签页省全量传输） */
  if (p === "/api/data" && request.method === "GET") {
    const uid = await readSession(env, request);
    if (!uid) return json({ error: "unauthorized" }, 401);
    const head = await readDataHead(env, uid);
    if (!head || !head.savedAt) return json({ savedAt: null, data: null });
    const etag = `"${head.savedAt}"`;
    if (ifNoneMatchHit(request.headers.get("If-None-Match"), head.savedAt)) {
      return new Response(null, { status: 304, headers: { ETag: etag, ...CORS_HEADERS } });
    }
    const obj = await env.BUCKET.get(`pt/data/${uid}.json`);
    if (!obj) return json({ savedAt: null, data: null });
    let payload;
    try {
      payload = await obj.json();
    } catch {
      return json({ savedAt: null, data: null }); // 数据损坏按空处理，避免 500 锁死客户端
    }
    return json(payload, 200, { ETag: etag });
  }

  /* 数据写：整份覆盖 + 乐观锁。校验在 R2 条件写上原子完成（读 etag → CAS 写），
     两个并发 PUT 只有一个成功，另一个收 409 + 当前版本号 */
  if (p === "/api/data" && request.method === "PUT") {
    const uid = await readSession(env, request);
    if (!uid) return json({ error: "unauthorized" }, 401);
    // 优先按 Content-Length（字节）拦截，再按字符数兜底
    if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY) {
      return json({ error: "payload too large (8MB max)" }, 413);
    }
    const body = await request.text();
    if (body.length > MAX_BODY) return json({ error: "payload too large (8MB max)" }, 413);
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return json({ error: "invalid json" }, 400);
    }
    if (!data || typeof data !== "object" || !Array.isArray(data.folders)) {
      return json({ error: "invalid data shape" }, 400);
    }
    const head = await readDataHead(env, uid);
    if (head && head.savedAt && request.headers.get("X-Base-SavedAt") !== head.savedAt) {
      return json({ error: "conflict", savedAt: head.savedAt }, 409);
    }
    const r = await writeDataCAS(env, uid, data, head);
    if (r.conflict) {
      // CAS 窗口内被并发写入：带上当前版本让客户端进入仲裁流程
      const nowHead = await readDataHead(env, uid);
      return json({ error: "conflict", savedAt: nowHead ? nowHead.savedAt : null }, 409);
    }
    await purgeSnaps(env, uid); // 快照已下线：顺手清理存量快照键
    return json({ ok: true, savedAt: r.savedAt });
  }

  /* 备忘录文本读：独立 R2 对象/版本，ETag=savedAt；If-None-Match 命中时只读 head 元数据返回 304 */
  if (p === "/api/memos" && request.method === "GET") {
    const uid = await readSession(env, request);
    if (!uid) return json({ error: "unauthorized" }, 401);
    const head = await readMemoHead(env, uid);
    if (!head || !head.savedAt) return json({ savedAt: null, texts: {} });
    const etag = `"${head.savedAt}"`;
    if (ifNoneMatchHit(request.headers.get("If-None-Match"), head.savedAt)) {
      return new Response(null, { status: 304, headers: { ETag: etag, ...CORS_HEADERS } });
    }
    const obj = await env.BUCKET.get(memoKey(uid));
    if (!obj) return json({ savedAt: null, texts: {} });
    let payload;
    try {
      payload = await obj.json();
    } catch {
      return json({ savedAt: null, texts: {} }); // 损坏按空处理，避免锁死客户端
    }
    const texts = payload && payload.texts && typeof payload.texts === "object" && !Array.isArray(payload.texts)
      ? payload.texts
      : {};
    return json({ savedAt: payload.savedAt || head.savedAt, texts }, 200, { ETag: etag });
  }

  /* 备忘录文本写：整份覆盖 + 乐观锁（与主数据同款 R2 CAS）；体积/形状校验在服务端兜底 */
  if (p === "/api/memos" && request.method === "PUT") {
    const uid = await readSession(env, request);
    if (!uid) return json({ error: "unauthorized" }, 401);
    if (Number(request.headers.get("Content-Length") || 0) > MEMO_MAX_BODY) {
      return json({ error: "payload too large (1MB max)" }, 413);
    }
    const body = await request.text();
    if (body.length > MEMO_MAX_BODY) return json({ error: "payload too large (1MB max)" }, 413);
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return json({ error: "invalid json" }, 400);
    }
    const texts = payload && payload.texts;
    if (!texts || typeof texts !== "object" || Array.isArray(texts)) {
      return json({ error: "invalid memo shape" }, 400);
    }
    for (const [id, text] of Object.entries(texts)) {
      if (typeof id !== "string" || !id || typeof text !== "string" || text.length > MEMO_TEXT_MAX) {
        return json({ error: "invalid memo text" }, 400);
      }
    }
    const head = await readMemoHead(env, uid);
    if (head && head.savedAt && request.headers.get("X-Base-SavedAt") !== head.savedAt) {
      return json({ error: "conflict", savedAt: head.savedAt }, 409);
    }
    const r = await writeMemoCAS(env, uid, texts, head);
    if (r.conflict) {
      const nowHead = await readMemoHead(env, uid);
      return json({ error: "conflict", savedAt: nowHead ? nowHead.savedAt : null }, 409);
    }
    return json({ ok: true, savedAt: r.savedAt });
  }

  /* 自定义页面背景：只保留最后一张。
     PUT 上传图片（WebP/JPEG/PNG/GIF，8MB 上限），覆盖同一个 R2 对象；
     GET 返回当前图片，客户端按主数据里的 bgImageVersion 做本地 Cache Storage 缓存，
     版本未变化时页面刷新不再请求网络。 */
  if (p === "/api/background" && request.method === "GET") {
    const uid = await readSession(env, request);
    if (!uid) return json({ error: "unauthorized" }, 401);
    const obj = await env.BUCKET.get(`pt/backgrounds/${uid}.bin`);
    if (!obj) return json({ error: "background not found" }, 404);
    const contentType = (obj.customMetadata && obj.customMetadata.contentType) || "image/webp";
    return new Response(obj.body, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, no-store",
        ...CORS_HEADERS,
      },
    });
  }
  if (p === "/api/background" && request.method === "PUT") {
    const uid = await readSession(env, request);
    if (!uid) return json({ error: "unauthorized" }, 401);
    if (Number(request.headers.get("Content-Length") || 0) > BG_MAX_BODY) {
      return json({ error: "background too large (8MB max)" }, 413);
    }
    const buf = await request.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > BG_MAX_BODY) {
      return json({ error: buf.byteLength ? "background too large (8MB max)" : "empty background" }, buf.byteLength ? 413 : 400);
    }
    const sniffed = sniffImageType(buf);
    if (!["image/webp", "image/jpeg", "image/png", "image/gif"].includes(sniffed)) {
      return json({ error: "unsupported image type" }, 415);
    }
    const savedAt = new Date(Math.max(Date.now(), Date.parse(lastIssuedSavedAt || 0) + 1)).toISOString();
    lastIssuedSavedAt = savedAt;
    await env.BUCKET.put(`pt/backgrounds/${uid}.bin`, buf, {
      customMetadata: { contentType: sniffed, savedAt },
    });
    return json({ ok: true, savedAt, contentType: sniffed });
  }

  /* favicon 代理：/api/favicon?domain=example.com
     R2 缓存 30 天；回源并发请求站点 /favicon.ico（短宽限）、Google s2(128)、DuckDuckGo，先到可用图片者胜；
     都没拿到时再抓首页 <link rel=icon> / apple-touch-icon 声明兜底（含 data:image 内联 SVG/PNG 图标；浏览器 UA，避免被站点当爬虫拦截）。
     失败 404（前端先直连站点 /favicon.ico 兜底，再降级字母磁贴）。v7 前缀用于丢弃此前的慢/错/模糊缓存，v 查询参数用于让浏览器重新拉取。
     refresh=1 时绕过 R2 缓存强制重抓（供“重新抓取图标”按钮单图标刷新；响应 no-store）。
     浏览器 HTTP 缓存：命中 30 天（新标签页重复打开零请求）；404 负缓存 1 天
     （拿不到图标的站点不因每次打开重复回源）。
     国内直连外网 favicon 服务不可靠，走自家 Worker 代理解决 */
  if (p === "/api/favicon" && request.method === "GET") {
    const domain = (url.searchParams.get("domain") || "").trim().toLowerCase();
    if (!DOMAIN_RE.test(domain) || domain.length > 253) return json({ error: "bad domain" }, 400);
    if (rateLimited("favicon", ip)) return json({ error: "too many requests" }, 429);
    const rawPath = url.searchParams.get("p") || "/";
    let pagePath = "/";
    if (rawPath.length <= 2048 && rawPath.startsWith("/") && !rawPath.startsWith("//")) {
      try {
        const pageUrlObj = new URL(`https://${domain}${rawPath}`);
        if (pageUrlObj.hostname.toLowerCase() === domain) pagePath = pageUrlObj.pathname + pageUrlObj.search;
      } catch { /* 非法路径退回根路径 */ }
    }
    const pageUrl = `https://${domain}${pagePath}`;
    const pageHash = pagePath === "/" ? "" : `@${await shortHash(pagePath)}`;
    const key = `pt/favicons/v7/${domain}${pageHash}.bin`;
    const refresh = url.searchParams.get("refresh") === "1";
    const cached = await env.BUCKET.get(key);
    if (cached && !refresh) {
      const fresh = !cached.customMetadata || !cached.customMetadata.fetchedAt ||
        Date.now() - Number(cached.customMetadata.fetchedAt) < FAVICON_TTL * 1000;
      if (fresh) {
        return new Response(cached.body, {
          headers: {
            "Content-Type": cached.customMetadata.contentType || "image/x-icon",
            "Cache-Control": "public, max-age=2592000",
            ...CORS_HEADERS,
          },
        });
      }
    }
    let timer;
    const found = await Promise.race([
      findFavicon(domain, pageUrl),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 10000); }),
    ]);
    clearTimeout(timer);
    if (found) {
      const { buf, contentType } = found;
      await env.BUCKET.put(key, buf, {
        customMetadata: { contentType, fetchedAt: String(Date.now()) },
      }).catch(() => { /* 缓存写失败不影响本次返回 */ });
      return new Response(buf, {
        headers: {
          "Content-Type": contentType,
          "Cache-Control": refresh ? "no-store" : "public, max-age=2592000",
          ...CORS_HEADERS,
        },
      });
    }
    return json(
      { error: "favicon not found" },
      404,
      { "Cache-Control": refresh ? "no-store" : "public, max-age=86400" } // 404 负缓存 1 天（强制刷新不缓存）
    );
  }

  /* 标题代理：/api/title?url=https://example.com
     收录书签未填名称时自动取网页 <title>。R2 缓存 30 天；仅读前 256KB、10s 超时，防大页面拖垮。
     浏览器缓存：命中 7 天、404 负缓存 1 天（标题短少变化，重复收录/重复打开零请求） */
  if (p === "/api/title" && request.method === "GET") {
    const raw = url.searchParams.get("url") || "";
    let target;
    try {
      target = new URL(raw);
    } catch {
      return json({ error: "bad url" }, 400);
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") return json({ error: "bad url" }, 400);
    if (rateLimited("title", ip)) return json({ error: "too many requests" }, 429);
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(target.href));
    const key = `pt/titles/${toHex(digest).slice(0, 32)}.json`;
    const cached = await env.BUCKET.get(key);
    if (cached) {
      try {
        const c = await cached.json();
        if (c && c.title && Date.now() - Number(c.fetchedAt || 0) < FAVICON_TTL * 1000) {
          return json({ title: c.title }, 200, { "Cache-Control": "public, max-age=604800" });
        }
      } catch { /* 缓存损坏走回源 */ }
    }
    let title = "";
    try {
      const res = await fetch(target.href, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; PoetryTabBot/1.0; +https://sync.pathmemos.com)" },
        redirect: "follow",
        signal: AbortSignal.timeout(10000),
        cf: { cacheTtl: 3600 },
      });
      if (res.ok && (res.headers.get("Content-Type") || "").includes("text/html")) {
        const csMatch = (res.headers.get("Content-Type") || "").match(/charset=([\w-]+)/i);
        const decoder = new TextDecoder(csMatch ? csMatch[1] : "utf-8", { fatal: false });
        const reader = res.body.getReader();
        let len = 0;
        const chunks = [];
        while (len < 262144) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          len += value.byteLength;
        }
        try { await reader.cancel(); } catch { /* 已读完 */ }
        const head = decoder.decode(concatChunks(chunks, len));
        const m = head.match(/<title[^>]*>([\s\S]{0,600}?)<\/title>/i);
        if (m) {
          title = decodeEntities(m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).slice(0, 120);
        }
      }
    } catch { /* 抓取失败按无标题处理 */ }
    if (!title) return json({ error: "title not found" }, 404, { "Cache-Control": "public, max-age=86400" });
    await env.BUCKET.put(key, JSON.stringify({ title, fetchedAt: String(Date.now()) })).catch(() => {});
    return json({ title }, 200, { "Cache-Control": "public, max-age=604800" });
  }

  return json({ error: "not found" }, 404);
}

/* 工具：拼接 Uint8Array 分块 */
function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/* 工具：解 HTML 常用实体（标题里最常见的一批） */
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/* 工具：取 HTML 标签属性（支持双引号/单引号/无引号） */
function htmlAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
}

/* 工具：通过文件头识别图片类型（站点常把 favicon 的 MIME 标错，不能只看 Content-Type） */
function sniffImageType(buf) {
  const u = new Uint8Array(buf);
  if (u.length >= 8 && u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47) return "image/png";
  if (u.length >= 3 && u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return "image/jpeg";
  if (u.length >= 4 && u[0] === 0x47 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x38) return "image/gif";
  if (
    u.length >= 12 &&
    u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 &&
    u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50
  ) return "image/webp";
  if (u.length >= 6 && u[0] === 0 && u[1] === 0 && (u[2] === 1 || u[2] === 2) && u[3] === 0) return "image/x-icon";
  if (u.length >= 2 && u[0] === 0x42 && u[1] === 0x4d) return "image/bmp";
  const head = new TextDecoder().decode(u.slice(0, Math.min(u.length, 512))).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return "";
}

/* 工具：估算图标清晰度（SVG 最高；位图取最大边像素） */
function iconMetric(buf, contentType = "") {
  const u = new Uint8Array(buf);
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("svg") || sniffImageType(buf) === "image/svg+xml") return 100000;
  if (u.length >= 24 && u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47) {
    const w = ((u[16] << 24) | (u[17] << 16) | (u[18] << 8) | u[19]) >>> 0;
    const h = ((u[20] << 24) | (u[21] << 16) | (u[22] << 8) | u[23]) >>> 0;
    return Math.max(w, h);
  }
  if (u.length >= 6 && u[0] === 0 && u[1] === 0 && (u[2] === 1 || u[2] === 2)) {
    const count = u[4] | (u[5] << 8);
    let best = 0;
    for (let i = 0; i < count && 6 + i * 16 + 16 <= u.length; i++) {
      const off = 6 + i * 16;
      best = Math.max(best, u[off] || 256, u[off + 1] || 256);
    }
    return best;
  }
  if (u.length >= 10 && u[0] === 0x47 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x38) {
    return Math.max(u[6] | (u[7] << 8), u[8] | (u[9] << 8));
  }
  if (u.length >= 4 && u[0] === 0xff && u[1] === 0xd8) {
    let i = 2;
    while (i + 9 < u.length) {
      if (u[i] !== 0xff) { i += 1; continue; }
      const marker = u[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { i += 2; continue; }
      if (marker === 0xda) break;
      const len = (u[i + 2] << 8) | u[i + 3];
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return Math.max((u[i + 5] << 8) | u[i + 6], (u[i + 7] << 8) | u[i + 8]);
      }
      i += 2 + len;
    }
  }
  return 0;
}

/* 工具：短哈希（用于把页面路径放进 R2 缓存键，避免同域多应用互相覆盖） */
async function shortHash(str) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* 工具：最多读取 maxBytes 的响应体（超过则取消读取并返回 null，避免大页面拖垮请求） */
async function readBodyLimited(res, maxBytes) {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks = [];
  let len = 0;
  try {
    while (len <= maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      len += value.byteLength;
    }
  } finally {
    try { await reader.cancel(); } catch { /* 已取消/已读完 */ }
  }
  if (len > maxBytes) return null;
  return concatChunks(chunks, len).buffer;
}

/* 工具：解析页面 <link rel=icon href="data:image/..."> 内联图标（浏览器能显示但网络抓不到的常见情况） */
function decodeDataImageUri(uri) {
  try {
    if (!uri || uri.length > 2_000_000) return null;
    const comma = uri.indexOf(",");
    if (comma < 0) return null;
    const meta = uri.slice(5, comma);
    const parts = meta.split(";");
    const mime = (parts[0] || "").trim().toLowerCase();
    if (!mime.startsWith("image/")) return null;
    const isBase64 = parts.slice(1).some((p) => p.trim().toLowerCase() === "base64");
    const payload = uri.slice(comma + 1);
    let buf;
    if (isBase64) {
      const binary = atob(payload.replace(/\s+/g, ""));
      const arr = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) arr[i] = binary.charCodeAt(i);
      buf = arr.buffer;
    } else {
      buf = new TextEncoder().encode(decodeURIComponent(payload)).buffer;
    }
    if (!buf || buf.byteLength < 1 || buf.byteLength > 512 * 1024) return null;
    return { buf, contentType: mime };
  } catch {
    return null;
  }
}

/* 工具：下载并校验一个候选 favicon（文件头/Content-Type 判定图片，响应体上限 512KB） */
async function fetchIconCandidate(url, timeoutMs = 4000) {
  if (url.startsWith("data:")) {
    const inline = decodeDataImageUri(url);
    if (!inline) return null;
    return { buf: inline.buf, contentType: sniffImageType(inline.buf) || inline.contentType };
  }
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": FAVICON_UA,
        "Accept": FAVICON_ACCEPT_IMAGE,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get("Content-Length") || 0);
    if (contentLength > 512 * 1024) return null;
    const buf = await readBodyLimited(res, 512 * 1024);
    if (!buf || buf.byteLength < 1) return null;
    const ct = (res.headers.get("Content-Type") || "").toLowerCase();
    const sniffed = sniffImageType(buf);
    const imageCt = ct.startsWith("image/") || ct.includes("icon");
    if (!sniffed && !imageCt) return null;
    if (!sniffed) {
      const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, 256))).trimStart().toLowerCase();
      if (head.startsWith("<!doctype html") || head.startsWith("<html")) return null;
    }
    return { buf, contentType: sniffed || ct || "image/x-icon" };
  } catch {
    return null;
  }
}

/* 工具：多源并发找图标：站点直取最多等 700ms；之后取 Google/DDG 先到者；都失败再扫描目标页面声明 */
async function findFavicon(domain, pageUrl) {
  const directP = fetchIconCandidate(`https://${domain}/favicon.ico`, 2200);
  const googleP = fetchIconCandidate(`https://www.google.com/s2/favicons?sz=128&domain=${encodeURIComponent(domain)}`, 3500);
  const ddgP = fetchIconCandidate(`https://icons.duckduckgo.com/ip3/${domain}.ico`, 3500);
  let timer;
  const directQuick = await Promise.race([
    directP,
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), 700); }),
  ]);
  clearTimeout(timer);
  let found = directQuick || await firstValidIcon([googleP, ddgP]);
  if (!found) found = await directP;
  if (found) {
    const metric = iconMetric(found.buf, found.contentType);
    if (metric >= 64) return found;
    /* 低分辨率（常见 favicon.ico 仅 16/32px）：尝试升级为页面声明的 SVG / 大尺寸图标；超时则保留原图 */
    let upgradeTimer;
    const upgraded = await Promise.race([
      (async () => {
        const candidates = await discoverIconCandidates(pageUrl);
        if (!candidates.length) return found;
        const results = await Promise.all(candidates.slice(0, 4).map((u) => fetchIconCandidate(u, 1800)));
        let best = found;
        let bestMetric = metric;
        for (const r of results) {
          if (!r) continue;
          const m = iconMetric(r.buf, r.contentType);
          if (m > bestMetric) {
            best = r;
            bestMetric = m;
          }
        }
        return best;
      })(),
      new Promise((resolve) => { upgradeTimer = setTimeout(() => resolve(found), 3000); }),
    ]);
    clearTimeout(upgradeTimer);
    return upgraded;
  }
  {
    const candidates = await discoverIconCandidates(pageUrl);
    if (candidates.length) {
      found = await firstValidIcon(candidates.slice(0, 4).map((u) => fetchIconCandidate(u, 1800)));
    }
  }
  return found;
}

/* 工具：多个候选请求中最先返回的可用图片（全部失败返回 null） */
function firstValidIcon(promises) {
  return new Promise((resolve) => {
    if (!promises.length) return resolve(null);
    let pending = promises.length;
    for (const p of promises) {
      Promise.resolve(p)
        .then((r) => {
          if (r) return resolve(r);
          pending -= 1;
          if (pending === 0) resolve(null);
        })
        .catch(() => {
          pending -= 1;
          if (pending === 0) resolve(null);
        });
    }
  });
}

/* 工具：抓取目标页面并解析 <link rel="icon"> / apple-touch-icon 候选地址（支持 data:image 内联图标） */
async function discoverIconCandidates(pageUrl) {
  const baseUrl = pageUrl;
  try {
    const res = await fetch(baseUrl, {
      headers: {
        "User-Agent": FAVICON_UA,
        "Accept": FAVICON_ACCEPT_HTML,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const contentType = (res.headers.get("Content-Type") || "").toLowerCase();
    if (!res.body) return [];
    if (contentType && !contentType.includes("text/html") && !contentType.includes("xhtml")) return [];
    const reader = res.body.getReader();
    const chunks = [];
    let len = 0;
    while (len < 131072) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      len += value.byteLength;
    }
    try { await reader.cancel(); } catch { /* 已读完 */ }
    const html = new TextDecoder("utf-8", { fatal: false }).decode(concatChunks(chunks, len));
    const base = res.url || baseUrl;
    const out = [];
    const linkRe = /<link\b[^>]*>/gi;
    let m;
    while ((m = linkRe.exec(html))) {
      const tag = m[0];
      const rel = htmlAttr(tag, "rel").toLowerCase();
      if (!rel || !rel.split(/\s+/).some((x) => x === "icon" || x === "apple-touch-icon" || x === "apple-touch-icon-precomposed")) continue;
      const href = decodeEntities(htmlAttr(tag, "href")).trim();
      if (!href) continue;
      const type = htmlAttr(tag, "type").toLowerCase();
      const sizes = htmlAttr(tag, "sizes");
      const pushCandidate = (candidateUrl) => {
        const lowerUrl = candidateUrl.toLowerCase();
        let hint = 0;
        if (type.includes("svg") || lowerUrl.startsWith("data:image/svg") || /\.svg(?:[?#]|$)/.test(lowerUrl)) {
          hint = 100000;
        } else {
          for (const sm of sizes.matchAll(/(\d+)x(\d+)/gi)) hint = Math.max(hint, Number(sm[1]), Number(sm[2]));
          if (!hint && rel.includes("apple-touch-icon")) hint = 180;
          if (!hint && type.includes("png")) hint = 64;
          if (!hint && type.includes("icon")) hint = 32;
        }
        out.push({ url: candidateUrl, hint });
      };
      if (href.toLowerCase().startsWith("data:")) {
        if (/^data:image\//i.test(href) && href.length <= 2_000_000) pushCandidate(href);
        continue;
      }
      try {
        const abs = new URL(href, base);
        if (abs.protocol === "https:" || abs.protocol === "http:") pushCandidate(abs.href);
      } catch { /* 忽略无法解析的 link */ }
    }
    const unique = new Map();
    for (const item of out) if (!unique.has(item.url)) unique.set(item.url, item);
    return [...unique.values()].sort((a, b) => b.hint - a.hint).slice(0, 6).map((o) => o.url);
  } catch {
    return [];
  }
}

/* ===== CORS 预检 ===== */
const corsHeaders = {
  ...CORS_HEADERS,
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
    }

    // 网页版：按路径取静态文件；仅对无扩展名的路径回退 index.html（SPA 路由），
    // 带扩展名的缺失文件（如 .html/.js）必须返回真实 404，避免错误内容伪装成页面
    const asset = await env.ASSETS.fetch(new Request("https://assets.local" + url.pathname, request));
    const isSpaRoute = asset.status === 404 && !url.pathname.includes(".");
    let res = isSpaRoute ? await env.ASSETS.fetch("https://assets.local/index.html") : asset;
    if ((res.headers.get("Content-Type") || "").includes("text/html")) {
      res = new Response(res.body, { status: res.status, headers: res.headers });
      res.headers.set("Cache-Control", "no-store");
      // 基础安全响应头。CSP 暂未加：Vite 产物含内联脚本/样式，需 'unsafe-inline' 才能工作，
      // 收益有限，待产物改为 nonce/hash 后再启用
      res.headers.set("X-Frame-Options", "DENY");
      res.headers.set("X-Content-Type-Options", "nosniff");
    } else if (url.pathname.startsWith("/assets/")) {
      // 带 hash 的构建产物：内容变文件名即变，可安全设为一年 immutable（新标签页冷启动提速）
      res = new Response(res.body, { status: res.status, headers: res.headers });
      res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
    return res;
  },
};
