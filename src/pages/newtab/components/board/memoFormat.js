/**
 * 备忘录 Markdown 快捷键的选区格式化纯函数。
 * 返回要替换的区间 [start, end)、替换文本 text，以及替换后应恢复的选区。
 * 行级操作（列表/引用）会把选区扩展到整行，完成后光标停在替换块末尾。
 */
function clampPos(n, len, fallback = 0) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(len, Math.max(0, Math.trunc(v)));
}

function wrapSelection(text, start, end, before, after) {
  const selected = text.slice(start, end);
  const selectionStart = start + before.length;
  return {
    start,
    end,
    text: before + selected + after,
    selectionStart,
    selectionEnd: selectionStart + selected.length,
  };
}

function lineRange(text, start, end) {
  if (start === end) {
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = text.indexOf("\n", start);
    return { lineStart, lineEnd: lineEnd === -1 ? text.length : lineEnd };
  }
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end - 1);
  return { lineStart, lineEnd: lineEnd === -1 ? text.length : lineEnd };
}

export function formatMemoSelection(value, start, end, action) {
  const text = String(value ?? "");
  const len = text.length;
  let s = clampPos(start, len, 0);
  let e = clampPos(end, len, s);
  if (s > e) [s, e] = [e, s];
  const selected = text.slice(s, e);

  switch (action) {
    case "bold":
      return wrapSelection(text, s, e, "**", "**");
    case "italic":
      return wrapSelection(text, s, e, "*", "*");
    case "code":
      return wrapSelection(text, s, e, "`", "`");
    case "strike":
      return wrapSelection(text, s, e, "~~", "~~");
    case "link": {
      if (selected) {
        const urlStart = s + selected.length + 3;
        return {
          start: s,
          end: e,
          text: `[${selected}](url)`,
          selectionStart: urlStart,
          selectionEnd: urlStart + 3,
        };
      }
      return {
        start: s,
        end: e,
        text: "[](url)",
        selectionStart: s + 3,
        selectionEnd: s + 6,
      };
    }
    case "ul":
    case "ol":
    case "quote": {
      const { lineStart, lineEnd } = lineRange(text, s, e);
      const block = text.slice(lineStart, lineEnd);
      const lines = block.split("\n");
      let replacement;
      if (action === "ul") replacement = lines.map((line) => `- ${line}`).join("\n");
      else if (action === "ol") replacement = lines.map((line, i) => `${i + 1}. ${line}`).join("\n");
      else replacement = lines.map((line) => `> ${line}`).join("\n");
      const caret = lineStart + replacement.length;
      return {
        start: lineStart,
        end: lineEnd,
        text: replacement,
        selectionStart: caret,
        selectionEnd: caret,
      };
    }
    default:
      return null;
  }
}
