/** 主题名映射（daisyUI）：settings.theme 的 light/dark/sync → data-theme */
export const THEME_NAMES = { light: "cupcake", dark: "halloween" };

export const CLOUD_SYNC = {
  url: "https://sync.pathmemos.com",
};

/** favicon 代理缓存协议版本：Worker R2 前缀与客户端 URL 参数需同步递增，用于丢弃旧缓存 */
export const FAVICON_PROXY_VERSION = 7;

/** 单张备忘录最大字符数（客户端输入限制；Worker 同样校验） */
export const MEMO_TEXT_MAX = 10000;

/** 备忘录卡片高度（像素）：默认 240，可在卡片 ⋯ 菜单自定义 */
export const MEMO_HEIGHT_DEFAULT = 240;
export const MEMO_HEIGHT_MIN = 200;
export const MEMO_HEIGHT_MAX = 2000;

/** 诗词标题字号（像素）：默认 27，设置中可调 18-48 */
export const POEM_FONT_SIZE_DEFAULT = 27;
export const POEM_FONT_SIZE_MIN = 18;
export const POEM_FONT_SIZE_MAX = 48;

/** 诗词文字颜色：首次加载按当前主题给一个初始值，之后由用户自定义，不随主题变化 */
export const POEM_COLOR_LIGHT = "#2d2a26";
export const POEM_COLOR_DARK = "#f5f0e8";
export function defaultPoemColor(theme) {
  const dark =
    theme === "dark" ||
    (theme === "sync" &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? POEM_COLOR_DARK : POEM_COLOR_LIGHT;
}

/** 分组磁贴图标大小档位（对应 App.css 的 CSS 变量） */
export const ICON_SIZE_OPTIONS = [
  { value: "small", label: "小" },
  { value: "medium", label: "中" },
  { value: "large", label: "大" },
  { value: "xlarge", label: "特大" },
];

/** 待办卡片底色预设（仅本卡作用域；文字仍沿用卡片深色） */
export const TODO_TONES = [
  { value: "paper", label: "暖白", bg: "#fffdf8", soft: "#f5f0e6", edge: "#e6ded0" },
  { value: "apricot", label: "米杏", bg: "#fdf4e8", soft: "#f5e8d4", edge: "#e8d5ba" },
  { value: "mist", label: "雾蓝", bg: "#eff5fb", soft: "#e2ecf6", edge: "#cfdeed" },
  { value: "mint", label: "薄荷", bg: "#eff8f1", soft: "#e0efe5", edge: "#cde0d3" },
  { value: "lilac", label: "浅紫", bg: "#f5f1fb", soft: "#ebe4f5", edge: "#dbd0e9" },
  { value: "rose", label: "淡粉", bg: "#fcf2f4", soft: "#f5e4e8", edge: "#e6d0d6" },
];

const unsplash = (id) => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=1920&q=80`;

/** 页面背景图片（选中后由浏览器下载并缓存，不经过我方服务器） */
export const BACKGROUND_IMAGES = [
  { label: "山间公路", url: unsplash("photo-1500530855697-b586d89ba3ee") },
  { label: "碧湖山色", url: unsplash("photo-1501785888041-af3ef285b470") },
  { label: "林间小道", url: unsplash("photo-1441974231531-c6227db76b6e") },
  { label: "湖畔木屋", url: unsplash("photo-1470770841072-f978cf4d019e") },
  { label: "海岸晨曦", url: unsplash("photo-1507525428034-b723cf961d3e") },
  { label: "星空雪山", url: unsplash("photo-1519681393784-d120267933ba") },
  { label: "远山云岭", url: unsplash("photo-1464822759023-fed622ff2c3b") },
  { label: "森林步道", url: unsplash("photo-1447752875215-b2761acb3c5d") },
  { label: "山谷晨雾", url: unsplash("photo-1506744038136-46273834b3fb") },
  { label: "原野雪山", url: unsplash("photo-1472214103451-9374bd1c798e") },
  { label: "雪山湖光", url: unsplash("photo-1493246507139-91e8fad9978e") },
];

export const SEARCH_ENGINES = {
  baidu: { label: "百度", url: "https://www.baidu.com/s?wd=" },
  google: { label: "Google", url: "https://www.google.com/search?q=" },
  bing: { label: "Bing", url: "https://www.bing.com/search?q=" },
  duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
};
