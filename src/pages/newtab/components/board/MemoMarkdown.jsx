import { memo, useMemo } from "react";

/** 仅允许安全协议；Markdown 链接/图片一律不渲染原始 HTML */
function normalizeUrl(raw) {
  let url = String(raw || "").trim();
  if (url.startsWith("<") && url.endsWith(">")) url = url.slice(1, -1).trim();
  if (!url) return "";
  // 协议相对地址在网页版/扩展页里统一补成 https
  if (url.startsWith("//")) url = "https:" + url;
  return url;
}

function safeHref(raw) {
  const url = normalizeUrl(raw);
  if (!url) return "";
  return /^(https?:\/\/|mailto:|tel:)/i.test(url) ? url : "";
}

function safeImageSrc(raw) {
  const url = normalizeUrl(raw);
  return /^https?:\/\//i.test(url) ? url : "";
}

/** 段落内换行按用户习惯显示为 <br>，而不是被 Markdown 合并成空格 */
function pushText(text, nodes, keyBase) {
  const parts = text.split("\n");
  parts.forEach((part, idx) => {
    if (idx > 0) nodes.push(<br key={`${keyBase}-br-${idx}`} />);
    if (part) nodes.push(part);
  });
}

const INLINE_RULES = [
  {
    re: /`([^`\n]+)`/y,
    render: (m, key) => <code key={key}>{m[1]}</code>,
  },
  {
    re: /!\[([^\]]*)\]\(\s*(<[^<>\n]+>|(?:[^()\s]+|\([^()\s]*\))+)(?:\s+(?:"([^"]*)"|'([^']*)'))?\s*\)/y,
    render: (m, key) => {
      const src = safeImageSrc(m[2]);
      if (!src) return <span key={key}>{m[1] || "图片"}</span>;
      return (
        <img
          key={key}
          src={src}
          alt={m[1] || ""}
          title={m[3] || m[4] || undefined}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
      );
    },
  },
  {
    re: /\[([^\]]+)\]\(\s*(<[^<>\n]+>|(?:[^()\s]+|\([^()\s]*\))+)(?:\s+(?:"([^"]*)"|'([^']*)'))?\s*\)/y,
    render: (m, key, prefix) => {
      const href = safeHref(m[2]);
      const label = parseInline(m[1], `${prefix}-label`);
      if (!href) return <span key={key}>{label}</span>;
      return (
        <a key={key} href={href} target="_blank" rel="noreferrer noopener" title={m[3] || m[4] || undefined}>
          {label}
        </a>
      );
    },
  },
  {
    re: /\*\*\*([\s\S]+?)\*\*\*|\b___([\s\S]+?)___\b/y,
    render: (m, key, prefix) => (
      <strong key={key}>
        <em>{parseInline(m[1] || m[2], `${prefix}-bi`)}</em>
      </strong>
    ),
  },
  {
    re: /\*\*([\s\S]+?)\*\*(?!\*)|\b__([\s\S]+?)__(?!_)\b/y,
    render: (m, key, prefix) => (
      <strong key={key}>{parseInline(m[1] || m[2], `${prefix}-b`)}</strong>
    ),
  },
  {
    re: /\*([^*\n]+)\*|\b_([^_\n]+)_\b/y,
    render: (m, key, prefix) => (
      <em key={key}>{parseInline(m[1] || m[2], `${prefix}-i`)}</em>
    ),
  },
  {
    re: /~~([\s\S]+?)~~/y,
    render: (m, key, prefix) => (
      <del key={key}>{parseInline(m[1], `${prefix}-s`)}</del>
    ),
  },
];

function parseInline(text, prefix = "md") {
  const nodes = [];
  let buffer = "";
  let i = 0;

  const flush = () => {
    if (!buffer) return;
    pushText(buffer, nodes, `${prefix}-t-${i}`);
    buffer = "";
  };

  while (i < text.length) {
    let matched = null;
    for (let r = 0; r < INLINE_RULES.length; r++) {
      const rule = INLINE_RULES[r];
      rule.re.lastIndex = i;
      const m = rule.re.exec(text);
      if (m) {
        matched = { rule, m, r };
        break;
      }
    }

    if (matched) {
      flush();
      const key = `${prefix}-${matched.r}-${i}`;
      nodes.push(matched.rule.render(matched.m, key, key));
      i += matched.m[0].length;
      continue;
    }

    // 反斜杠转义：\* 等按字面量显示
    if (text[i] === "\\" && i + 1 < text.length) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }

    buffer += text[i];
    i += 1;
  }

  flush();
  return nodes;
}

function isBlockStart(line) {
  return (
    /^\s{0,3}(`{3,}|~{3,})/.test(line) ||
    /^\s{0,3}(#{1,6})\s+/.test(line) ||
    /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*([-*+]|\d+[.)])\s+/.test(line)
  );
}

function parseBlocks(input) {
  const lines = String(input || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      blocks.push({ type: "blank" });
      i += 1;
      continue;
    }

    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const code = [];
      i += 1;
      const close = new RegExp(`^\\s{0,3}${marker}{${len},}\\s*$`);
      while (i < lines.length && !close.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", code: code.join("\n") });
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1].length,
        text: heading[2].replace(/\s+#+\s*$/, "").trim(),
      });
      i += 1;
      continue;
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", blocks: parseBlocks(quoteLines.join("\n")) });
      continue;
    }

    const unordered = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      const isOrdered = !!ordered;
      const itemRe = isOrdered ? /^\s*(\d+)[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      const start = isOrdered ? Number(ordered[1]) : 1;
      const items = [];
      while (i < lines.length) {
        const m = itemRe.exec(lines[i]);
        if (!m) break;
        let itemText = isOrdered ? m[2] : m[1];
        let task = null;
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(itemText);
        if (taskMatch) {
          task = taskMatch[1].toLowerCase() === "x";
          itemText = taskMatch[2];
        }
        items.push({ text: itemText.trim(), task });
        i += 1;
      }
      blocks.push({ type: isOrdered ? "ol" : "ul", start, items });
      continue;
    }

    const paraLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n").trim() });
  }

  // 保留正文中间的空行；只裁掉首尾空白行，避免末尾换行撑出空白
  while (blocks.length && blocks[0].type === "blank") blocks.shift();
  while (blocks.length && blocks[blocks.length - 1].type === "blank") blocks.pop();
  return blocks;
}

function renderBlocks(blocks, prefix = "md") {
  return blocks.map((block, index) => {
    const key = `${prefix}-${index}`;

    if (block.type === "paragraph") {
      return <p key={key}>{parseInline(block.text, key)}</p>;
    }
    if (block.type === "blank") {
      return <div key={key} className="md-blank-line" aria-hidden="true" />;
    }
    if (block.type === "heading") {
      const Tag = `h${block.level}`;
      return <Tag key={key}>{parseInline(block.text, key)}</Tag>;
    }
    if (block.type === "code") {
      return (
        <pre key={key}>
          <code>{block.code}</code>
        </pre>
      );
    }
    if (block.type === "hr") {
      return <hr key={key} />;
    }
    if (block.type === "quote") {
      return <blockquote key={key}>{renderBlocks(block.blocks, `${key}-q`)}</blockquote>;
    }
    if (block.type === "ul" || block.type === "ol") {
      const ListTag = block.type;
      return (
        <ListTag key={key} start={block.type === "ol" ? block.start : undefined}>
          {block.items.map((item, itemIndex) => {
            const itemKey = `${key}-li-${itemIndex}`;
            if (item.task !== null) {
              return (
                <li key={itemKey} className="md-task">
                  <span className="md-task-box" aria-hidden="true">
                    {item.task ? "☑" : "☐"}
                  </span>
                  <span>{parseInline(item.text, itemKey)}</span>
                </li>
              );
            }
            return <li key={itemKey}>{parseInline(item.text, itemKey)}</li>;
          })}
        </ListTag>
      );
    }
    return null;
  });
}

function MemoMarkdownBase({ text }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return <div className="board-memo-markdown">{renderBlocks(blocks, "md")}</div>;
}

const MemoMarkdown = memo(MemoMarkdownBase);

export default MemoMarkdown;
