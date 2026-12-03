/* Markdown, drawn as nodes. Enough for the mock: headings, paragraphs, lists, quotes, tables, fenced code,
   and bold, italic, code and links inside a line. It never makes an element from the text itself, so what an
   agent writes cannot become part of the page. The real interface may swap this for a fuller one that keeps
   the same promise. */

import { ico, make } from "./dom.ts";

const FENCE = /^```\s*([\w+-]*)\s*$/;
const HEADING = /^(#{1,4})\s+(.*)$/;
const ITEM = /^\s*([-*]|\d+[.)])\s+(.*)$/;
const QUOTE = /^>\s?(.*)$/;
const RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** The words of one line, with **bold**, *italic*, `code` and [links](https://…). */
export function inline(text: string, into: Node) {
  const marks = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\([^)\s]+\))/g;
  let at = 0;
  for (const m of text.matchAll(marks)) {
    if (m.index > at) into.appendChild(document.createTextNode(text.slice(at, m.index)));
    const found = m[0];
    if (m[1]) into.appendChild(make("code", "", found.slice(1, -1)));
    else if (m[2]) inline(found.slice(2, -2), into.appendChild(make("strong")));
    else if (m[3]) inline(found.slice(1, -1), into.appendChild(make("em")));
    else {
      const [, words = "", href = ""] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(found) ?? [];
      // Only an address on the web becomes a link; anything else stays as the words it was.
      if (/^https?:\/\//.test(href)) {
        const a = make("a", "", words);
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        into.appendChild(a);
      } else into.appendChild(document.createTextNode(words));
    }
    at = m.index + found.length;
  }
  if (at < text.length) into.appendChild(document.createTextNode(text.slice(at)));
}

/** A block of code with its language named and a button to copy it (tofu's .t-code). */
export function codeBlock(code: string, lang = ""): HTMLElement {
  const box = make("div", "t-code");
  const pre = make("pre");
  pre.append(make("code", "", code));
  const copy = make("button", "t-btn icon small quiet");
  copy.type = "button";
  copy.dataset.copy = "";
  copy.setAttribute("aria-label", "Copy");
  copy.append(ico("copy"));
  box.append(pre, copy);
  if (lang) {
    box.dataset.lang = lang;
    box.classList.add("p-code-named");
  }
  return box;
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

export function markdown(source: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const lines = source.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      // A fence still being written has no end yet: it is code all the same.
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      out.append(codeBlock(body.join("\n"), fence[1]));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const h = make(`h${Math.min(4, heading[1]!.length + 1)}` as "h2");
      inline(heading[2]!, h);
      out.append(h);
      i++;
      continue;
    }
    if (line.includes("|") && RULE.test(lines[i + 1] ?? "")) {
      const table = make("table");
      const head = table.createTHead().insertRow();
      for (const c of cells(line)) inline(c, head.appendChild(make("th")));
      i += 2;
      const body = table.createTBody();
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        const row = body.insertRow();
        for (const c of cells(lines[i]!)) inline(c, row.insertCell());
        i++;
      }
      const wrap = make("div", "p-prose-table");
      wrap.append(table);
      out.append(wrap);
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const list = make(/\d/.test(item[1]!) ? "ol" : "ul");
      // A numbered list that code or a table broke in two carries on from its own number.
      if (list instanceof HTMLOListElement) list.start = parseInt(item[1]!, 10) || 1;
      while (i < lines.length) {
        const next = ITEM.exec(lines[i]!);
        if (!next) break;
        inline(next[2]!, list.appendChild(make("li")));
        i++;
      }
      out.append(list);
      continue;
    }
    if (QUOTE.test(line)) {
      const quote = make("blockquote");
      const words: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) words.push(QUOTE.exec(lines[i++]!)![1]!);
      inline(words.join(" "), quote.appendChild(make("p")));
      out.append(quote);
      continue;
    }
    const words: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !FENCE.test(lines[i]!) && !HEADING.test(lines[i]!) && !ITEM.test(lines[i]!) && !QUOTE.test(lines[i]!)) {
      words.push(lines[i++]!);
    }
    inline(words.join(" "), out.appendChild(make("p")));
  }
  return out;
}
