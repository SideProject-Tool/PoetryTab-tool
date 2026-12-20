/** 主题名映射（daisyUI）：settings.theme 的 light/dark/sync → data-theme */
export const THEME_NAMES = { light: "cupcake", dark: "halloween" };

export const FONTNAME_LIST = [
  // 江西拙楷（手写楷体，含应用全量字符子集）
  "JXZhuoKai",
];

export const CLOUD_SYNC = {
  url: "https://sync.pathmemos.com",
};

/** favicon 代理缓存协议版本：Worker R2 前缀与客户端 URL 参数需同步递增，用于丢弃旧缓存 */
export const FAVICON_PROXY_VERSION = 7;

/** 启动校验频率选项（分钟）：页面内容变化不频繁时尽量复用缓存，减少启动请求 */
export const SYNC_FREQ_OPTIONS = [
  { value: 10, label: "10 分钟" },
  { value: 30, label: "30 分钟" },
  { value: 60, label: "1 小时" },
  { value: 360, label: "6 小时" },
  { value: 1440, label: "1 天" },
];

export const SEARCH_ENGINES = {
  baidu: { label: "百度", url: "https://www.baidu.com/s?wd=" },
  google: { label: "Google", url: "https://www.google.com/search?q=" },
  bing: { label: "Bing", url: "https://www.bing.com/search?q=" },
  duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
};
