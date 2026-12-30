/**
 * 零依赖、纯 DOM 的轻量 Markdown 渲染器（严禁 innerHTML / outerHTML）。
 *
 * 支持：
 * - 标题：`#` / `##` / `###` / `####`（映射为 h3/h4 语义标题块，避免页面 h1 冲突）
 * - 无序列表：`- ` / `* `；有序列表：`1. `（支持 `1) `）
 * - 分割线：`---` / `***` / `___`
 * - 段落与换行（段内单换行渲染为 <br>）
 * - 行内：`**加粗**`、`*斜体*`、`` `行内代码` ``
 *
 * 安全与性能：
 * - 所有文本经 document.createTextNode / textContent 写入，原始 HTML（如 <script>、<img onerror>）
 *   天然只作为纯文本显示，绝不被解析为 DOM；
 * - 全程使用线性扫描 + indexOf，无回溯正则；未闭合标记（流式中途）按原文本降级，不吞字。
 */

function appendInline(parent: HTMLElement, text: string): void {
  let buffer = '';
  const flush = (): void => {
    if (buffer) {
      parent.append(buffer);
      buffer = '';
    }
  };
  const source = String(text ?? '');
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '`') {
      const close = source.indexOf('`', i + 1);
      if (close > i + 1) {
        flush();
        const code = document.createElement('code');
        code.className = 'ai-md-code';
        code.textContent = source.slice(i + 1, close);
        parent.append(code);
        i = close + 1;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }
    if (ch === '*' && source[i + 1] === '*') {
      const close = source.indexOf('**', i + 2);
      if (close > i + 2) {
        flush();
        const strong = document.createElement('strong');
        appendInline(strong, source.slice(i + 2, close));
        parent.append(strong);
        i = close + 2;
        continue;
      }
      // 未闭合加粗标记：按原文本降级，不吞字
      buffer += '**';
      i += 2;
      continue;
    }
    if (ch === '*') {
      // 单星斜体：向后寻找非「**」的单个 *，中间非空才算闭合
      let close = -1;
      for (let j = i + 1; j < source.length; j += 1) {
        if (source[j] !== '*') continue;
        if (source[j + 1] === '*') {
          j += 1;
          continue;
        }
        close = j;
        break;
      }
      if (close > i + 1) {
        flush();
        const em = document.createElement('em');
        appendInline(em, source.slice(i + 1, close));
        parent.append(em);
        i = close + 1;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }
    buffer += ch;
    i += 1;
  }
  flush();
}

const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const UNORDERED_RE = /^[-*]\s+(.+)$/;
const ORDERED_RE = /^\d+[.)]\s+(.+)$/;
const RULE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;

function renderInlineBlock(tagName: string, className: string, content: string): HTMLElement {
  const node = document.createElement(tagName);
  node.className = className;
  appendInline(node, content);
  return node;
}

/** 把 Markdown 文本渲染进容器（先清空原内容，纯 DOM 节点重建）。 */
export function renderMarkdownInto(
  container: HTMLElement | null | undefined,
  text: string | null | undefined,
): void {
  if (!container) return;
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const blocks: HTMLElement[] = [];
  let paragraphLines: string[] = [];
  let listEl: HTMLElement | null = null;
  let listKind: 'ul' | 'ol' | null = null;

  const flushParagraph = (): void => {
    if (!paragraphLines.length) return;
    const p = document.createElement('p');
    p.className = 'ai-md-p';
    paragraphLines.forEach((line, index) => {
      if (index > 0) p.append(document.createElement('br'));
      appendInline(p, line);
    });
    blocks.push(p);
    paragraphLines = [];
  };
  const flushList = (): void => {
    if (listEl) blocks.push(listEl);
    listEl = null;
    listKind = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trimStart();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1]!.length;
      const tag = level >= 4 ? 'h4' : 'h3';
      blocks.push(renderInlineBlock(tag, `ai-md-heading ai-md-h${level}`, heading[2]!));
      continue;
    }

    if (RULE_RE.test(trimmed)) {
      flushParagraph();
      flushList();
      const rule = document.createElement('hr');
      rule.className = 'ai-md-rule';
      blocks.push(rule);
      continue;
    }

    const unordered = UNORDERED_RE.exec(trimmed);
    if (unordered) {
      flushParagraph();
      if (listKind !== 'ul' || !listEl) {
        flushList();
        listKind = 'ul';
        listEl = document.createElement('ul');
        listEl.className = 'ai-md-list ai-md-ul';
      }
      const li = renderInlineBlock('li', 'ai-md-li', unordered[1]!);
      listEl.append(li);
      continue;
    }

    const ordered = ORDERED_RE.exec(trimmed);
    if (ordered) {
      flushParagraph();
      if (listKind !== 'ol' || !listEl) {
        flushList();
        listKind = 'ol';
        listEl = document.createElement('ol');
        listEl.className = 'ai-md-list ai-md-ol';
      }
      const li = renderInlineBlock('li', 'ai-md-li', ordered[1]!);
      listEl.append(li);
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();
  container.replaceChildren(...blocks);
}
