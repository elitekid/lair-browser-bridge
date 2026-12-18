// PROTOCOL 2.9 share: page-side readers. Each takes one JSON argument (see src/injected/README.md).

/**
 * The current selection of the main frame as markdown, with the nearest heading before it. Values of inputs, text areas
 * and select boxes (password fields included) are never read; scripts, styles and invisible elements are skipped.
 * Stops collecting once the text passes maxChars (the caller cuts and marks it truncated).
 */
export function collectSelection(arg: { maxChars: number }): { markdown: string; heading: string; truncated: boolean } {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return { markdown: "", heading: "", truncated: false };
  const range = selection.getRangeAt(0);
  const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "INPUT", "TEXTAREA", "SELECT", "OPTION", "IFRAME",
    "OBJECT", "EMBED", "CANVAS", "VIDEO", "AUDIO", "svg", "SVG", "HEAD"]);
  let size = 0;
  const full = () => size > arg.maxChars;
  const web = (url: string) => /^(https?:|mailto:)/i.test(url) && url.length <= 2048;
  // Addresses go out without user:password@.
  const address = (url: string) => {
    try { const parsed = new URL(url); parsed.username = ""; parsed.password = ""; return parsed.href; } catch { return url; }
  };
  const hidden = (el: Element) => skip.has(el.tagName) || !!(el as HTMLElement).inert ||
    (typeof el.checkVisibility === "function" && !el.checkVisibility());
  // Blank lines off both ends by moving two indexes (a regex here can go quadratic on long runs of newlines).
  const trimNewlines = (text: string) => {
    let from = 0, to = text.length;
    while (from < to && text[from] === "\n") from++;
    while (to > from && text[to - 1] === "\n") to--;
    return text.slice(from, to);
  };
  const block = (text: string) => text.trim() ? "\n\n" + text.trim() + "\n\n" : "";
  const isBlock = (el: Element) => {
    const display = getComputedStyle(el).display;
    return /^(block|flex|grid|list-item|table|flow-root)/.test(display);
  };

  const textOf = (node: Text, pre: boolean) => {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    // Never more than what is still allowed: one huge text node must not go out whole.
    const text = node.data.slice(start, Math.min(end, start + (arg.maxChars - size + 1) * 4));
    return (pre ? text : text.replace(/\s+/g, " ")).slice(0, Math.max(0, arg.maxChars - size + 1));
  };

  const children = (el: Node, pre: boolean): string => {
    let out = "";
    for (let child = el.firstChild; child && !full(); child = child.nextSibling) out += render(child, pre);
    return out;
  };

  const list = (el: Element, pre: boolean, ordered: boolean) => {
    let n = Number((el as HTMLOListElement).start) || 1;
    let out = "";
    for (const item of Array.from(el.children)) {
      if (full()) break;
      if (!range.intersectsNode(item)) { if (item.tagName === "LI") n++; continue; }
      const body = item.tagName === "LI" ? children(item, pre).trim() : render(item, pre).trim();
      if (!body) continue;
      const mark = ordered ? n++ + ". " : "- ";
      out += mark + body.replace(/\n/g, "\n" + " ".repeat(mark.length)) + "\n";
    }
    return block(out);
  };

  const table = (el: Element, pre: boolean) => {
    const rows: string[] = [];
    for (const row of Array.from((el as HTMLTableElement).rows ?? [])) {
      if (full()) break;
      if (!range.intersectsNode(row)) continue;
      const cells = Array.from(row.cells).filter(cell => range.intersectsNode(cell))
        .map(cell => children(cell, pre).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim());
      if (cells.length) rows.push("| " + cells.join(" | ") + " |");
      if (rows.length === 1) rows.push("|" + " --- |".repeat(cells.length));
    }
    return block(rows.join("\n"));
  };

  function render(node: Node, pre: boolean): string {
    if (full() || !range.intersectsNode(node)) return "";
    if (node.nodeType === Node.TEXT_NODE) {
      const text = textOf(node as Text, pre);
      size += text.length;
      return text;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as Element;
    if (hidden(el)) return "";
    const tag = el.tagName;
    switch (tag) {
      case "BR": return "\n";
      case "HR": return block("---");
      case "IMG": {
        const img = el as HTMLImageElement;
        const src = img.currentSrc || img.src;
        const alt = img.alt.slice(0, 300);
        const out = web(src) ? `![${alt.replace(/[\[\]\n]/g, " ").trim()}](${address(src)})` : alt;
        size += out.length;
        return out;
      }
      case "PRE": return block("```\n" + trimNewlines(children(el, true)) + "\n```");
      case "UL": return list(el, pre, false);
      case "OL": return list(el, pre, true);
      case "TABLE": return table(el, pre);
    }
    const inner = children(el, pre);
    switch (tag) {
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return block("#".repeat(Number(tag[1])) + " " + inner.replace(/\s+/g, " ").trim());
      case "A": {
        const href = (el as HTMLAnchorElement).href;
        if (!inner.trim() || !web(href)) return inner;
        size += href.length;
        return `[${inner.trim()}](${address(href)})`;
      }
      case "STRONG": case "B": return inner.trim() ? `**${inner.trim()}**` : inner;
      case "EM": case "I": return inner.trim() ? `_${inner.trim()}_` : inner;
      case "CODE": return pre || !inner.trim() ? inner : "`" + inner.trim() + "`";
      case "BLOCKQUOTE": return block(inner.trim().split("\n").map(line => "> " + line).join("\n"));
    }
    return isBlock(el) ? block(inner) : inner;
  }

  // Start from the element holding the whole selection, so a selection inside one paragraph keeps its inline marks.
  let root: Node = range.commonAncestorContainer;
  let pre = false;
  for (let up: Node | null = root; up; up = up.parentNode) if ((up as Element).tagName === "PRE") pre = true;
  const markdown = root.nodeType === Node.TEXT_NODE ? textOf(root as Text, pre) : render(root, pre);

  // Heading text under the same rules as the body: no field values, scripts, styles or hidden parts.
  const plain = (el: Element) => {
    let out = "";
    const walk = (node: Node) => {
      if (out.length > 1000) return;
      if (node.nodeType === Node.TEXT_NODE) out += (node as Text).data.slice(0, 1001 - out.length);
      else if (node.nodeType === Node.ELEMENT_NODE && !hidden(node as Element)) {
        for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
      }
    };
    walk(el);
    return out.slice(0, 1000);
  };
  let heading = "";
  const start = range.startContainer;
  for (const h of Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6"))) {
    if (!(h.contains(start) || h.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    // A hidden heading does not count: the nearest visible one before it stays.
    if (!hidden(h)) heading = plain(h);
  }
  return { markdown, heading, truncated: full() };
}

/** Text of the first link to url on the page ("" when there is none). */
export function linkText(arg: { url: string; maxChars: number }): string {
  for (const link of Array.from(document.links)) {
    if ((link as HTMLAnchorElement).href === arg.url) {
      return ((link as HTMLElement).innerText || link.getAttribute("aria-label") || link.getAttribute("title") || "")
        .slice(0, arg.maxChars * 2);
    }
  }
  return "";
}

/** alt text of an image shown from src ("" when not found). */
export function imageAlt(arg: { src: string }): string {
  for (const img of Array.from(document.images)) {
    if (img.currentSrc === arg.src || img.src === arg.src) return img.alt;
  }
  return "";
}

/** Reads an image with the page's own rights (cache first) as a data: URL; "" when it fails or is too big. */
export async function fetchImage(arg: { src: string; maxBytes: number }): Promise<string> {
  try {
    const response = await fetch(arg.src, { cache: "force-cache", credentials: "include" });
    if (!response.ok) return "";
    const blob = await response.blob();
    if (blob.size > arg.maxBytes) return "";
    return await new Promise<string>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.onerror = () => resolve("");
      reader.readAsDataURL(blob);
    });
  } catch {
    return "";
  }
}
