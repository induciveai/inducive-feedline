// Feedline API — Inducive (inducive.ai)
// Batch article extraction + RSS/Atom/JSON-Feed ingestion for newsletter and
// feed pipelines: title, author, date, image and clean body in one call.
//
// Pure fetch + parse in the request path (no LLM), so marginal cost ~ $0.
// Self-contained (htmlparser2 only); deployable through wrangler.
//
// Every successful full-text article reports one billing unit via the
// `X-Magicapi-Billing: API=N` response header, so api.market's plans meter in
// "articles", not "requests". Failed / summary-only items are free.

import { parseDocument } from "htmlparser2";

const USER_AGENT =
  "Mozilla/5.0 (compatible; FeedlineBot/1.0; +https://inducive.ai) AppleWebKit/537.36";
const MAX_BYTES = 5 * 1024 * 1024;

const MAX_URLS = 50; // per /extract call
const MAX_FEEDS = 10; // per /feed call
const MAX_ITEMS_PER_FEED = 50; // items parsed per feed
const MAX_TOTAL_ITEMS = 500; // hard cap on extractions per call

// ---------- helpers ----------

function json(data, status = 200, units) {
  const bill = units != null ? units : status >= 200 && status < 300 ? 1 : 0;
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, GET, OPTIONS",
      "access-control-allow-headers": "content-type",
      "x-magicapi-billing": "API=" + bill + ";",
    },
  });
}

const isElement = (n) => n && n.type === "tag" && typeof n.name === "string";
const tagName = (n) => (n.name || "").toLowerCase();

function forEachNode(root, fn) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    fn(n);
    const children = n.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
}

function findAll(root, match) {
  const out = [];
  forEachNode(root, (n) => {
    if (match(n)) out.push(n);
  });
  return out;
}

function findFirst(root, match) {
  let found = null;
  const stack = [root];
  while (stack.length && !found) {
    const n = stack.pop();
    if (n && n !== root && match(n)) {
      found = n;
      break;
    }
    const children = (n && n.children) || [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found;
}

function textLen(node) {
  let len = 0;
  forEachNode(node, (n) => {
    if (n.type === "text") len += n.data.replace(/\s+/g, " ").trim().length;
  });
  return len;
}

function attr(n, name) {
  if (!n.attribs) return null;
  const v = n.attribs[name];
  return v == null ? null : String(v);
}

function metaContent(root, names, props) {
  const metas = findAll(root, (n) => isElement(n) && tagName(n) === "meta");
  for (const m of metas) {
    const key = attr(m, "property") || attr(m, "name") || "";
    const lc = key.toLowerCase();
    if (
      (names && names.includes(attr(m, "name") || "")) ||
      (props && props.includes(lc))
    ) {
      const c = attr(m, "content");
      if (c && c.trim()) return decodeEntities(c.trim());
    }
  }
  return null;
}

function textOf(node) {
  let s = "";
  forEachNode(node, (n) => {
    if (n.type === "text") s += decodeEntities(n.data);
  });
  return s;
}

// ---------- metadata ----------

function extractTitle(root) {
  const og = metaContent(root, null, ["og:title"]);
  if (og) return og;
  const t = findFirst(root, (n) => isElement(n) && tagName(n) === "title");
  if (t) return textOf(t).replace(/\s+/g, " ").trim();
  return null;
}

function extractAuthor(root) {
  const direct = metaContent(
    root,
    ["author", "byl", "parsely-author", "dc.creator", "article:author"],
    ["article:author", "og:article:author"]
  );
  if (direct) return direct;
  const a = findFirst(
    root,
    (n) => isElement(n) && tagName(n) === "a" && (attr(n, "rel") || "").includes("author")
  );
  return a ? textOf(a).replace(/\s+/g, " ").trim() : null;
}

function extractDate(root) {
  const raw = metaContent(
    root,
    [
      "date", "pubdate", "publish_date", "dc.date", "parsely-pub-date",
      "datePublished", "citation_date", "article:published_time",
    ],
    [
      "article:published_time", "og:article:published_time",
      "article_published_time", "datePublished",
    ]
  );
  if (raw) return raw;
  const t = findFirst(
    root,
    (n) => isElement(n) && tagName(n) === "time" && (attr(n, "datetime") || attr(n, "pubdate"))
  );
  if (t) return attr(t, "datetime") || attr(t, "pubdate");
  return null;
}

function extractImage(root, base) {
  const link = findFirst(
    root,
    (n) => isElement(n) && tagName(n) === "link" && (attr(n, "rel") || "").toLowerCase().includes("image_src")
  );
  const og =
    metaContent(root, ["twitter:image"], ["og:image", "og:image:url"]) ||
    (link && attr(link, "href"));
  if (og) return absUrl(og, base);
  const img = findFirst(root, (n) => isElement(n) && tagName(n) === "img" && attr(n, "src"));
  return img ? absUrl(attr(img, "src"), base) : null;
}

function extractDescription(root) {
  return metaContent(root, ["description", "twitter:description"], ["og:description"]) || null;
}

function absUrl(raw, base) {
  if (!raw) return null;
  try {
    return new URL(raw, base).toString();
  } catch {
    return raw;
  }
}

// ---------- main content extraction ----------

const SKIP_TAGS = new Set([
  "script", "style", "noscript", "iframe", "svg", "canvas", "form", "template",
  "input", "button", "select", "textarea", "object", "embed", "link", "meta", "head",
]);
const SKIP_ROLE = new Set(["navigation", "complementary", "banner", "contentinfo", "search", "dialog"]);
const NOISE_WORDS = new Set([
  "nav", "navigation", "menu", "sidebar", "footer", "header", "related", "share",
  "social", "comment", "comments", "advert", "ad", "ads", "sponsor", "promo",
  "popup", "cookie", "banner", "newsletter", "subscribe", "pagination",
  "breadcrumb", "toolbar", "widget", "search", "login", "signup", "masthead",
  "aside", "sticky", "recirculation", "recommendation",
]);
const CONTENT_WORDS = new Set([
  "article", "post", "entry", "content", "story", "body", "main", "page", "single",
]);

function classHasNoise(cls) {
  const tokens = cls.toLowerCase().split(/[\s\-_:]+/);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (NOISE_WORDS.has(t) && !CONTENT_WORDS.has(tokens[i - 1])) return true;
  }
  return false;
}

function isNoiseElement(n) {
  const name = tagName(n);
  if (SKIP_TAGS.has(name)) return true;
  const role = (attr(n, "role") || "").toLowerCase();
  if (SKIP_ROLE.has(role)) return true;
  const cls = (attr(n, "class") || "") + " " + (attr(n, "id") || "");
  if (cls.trim() && classHasNoise(cls)) return true;
  if ((attr(n, "aria-hidden") || "").toLowerCase() === "true") return true;
  return false;
}

function scoreContent(el) {
  const txt = textLen(el);
  if (txt < 250) return -1;
  let p = 0;
  let tagCount = 1;
  forEachNode(el, (n) => {
    if (isElement(n)) {
      tagCount++;
      if (tagName(n) === "p") p++;
    }
  });
  const density = txt / Math.max(1, tagCount);
  return p * 50 + density * 40 + Math.log10(txt + 1) * 100;
}

const CONTENT_CLASS_RE = /(^|[\s\-_])(article|post|entry|content|story|main|body)([\s\-_]|$)/i;

function findMainContent(root) {
  let best = null;
  let bestScore = 0;
  const candidates = findAll(root, (n) => {
    if (!isElement(n)) return false;
    const name = tagName(n);
    if (name === "html" || name === "head" || name === "body") return false;
    if (name === "article" || name === "main") return true;
    const cls = (attr(n, "class") || "") + " " + (attr(n, "id") || "");
    return CONTENT_CLASS_RE.test(cls);
  });
  for (const c of candidates) {
    const s = scoreContent(c);
    if (s > bestScore) {
      bestScore = s;
      best = c;
    }
  }
  if (best && bestScore > 0) return best;
  return findFirst(root, (n) => isElement(n) && tagName(n) === "body") || root;
}

// ---------- markdown rendering ----------

function decodeEntitiesClean(s) {
  return decodeEntities(String(s));
}

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  nbsp: "\u00a0", shy: "\u00ad",
  ndash: "\u2013", mdash: "\u2014", lsquo: "\u2018", rsquo: "\u2019", sbquo: "\u201a",
  ldquo: "\u201c", rdquo: "\u201d", bdquo: "\u201e", dagger: "\u2020", Dagger: "\u2021",
  bull: "\u2022", hellip: "\u2026", permil: "\u2030", prime: "\u2032", Prime: "\u2033",
  lsaquo: "\u2039", rsaquo: "\u203a", oline: "\u203e", frasl: "\u2044",
  middot: "\u00b7", iexcl: "\u00a1", iquest: "\u00bf", laquo: "\u00ab", raquo: "\u00bb",
  cent: "\u00a2", pound: "\u00a3", yen: "\u00a5", euro: "\u20ac", curren: "\u00a4",
  sect: "\u00a7", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", deg: "\u00b0",
  plusmn: "\u00b1", sup1: "\u00b9", sup2: "\u00b2", sup3: "\u00b3", micro: "\u00b5",
  para: "\u00b6", macr: "\u00af", cedil: "\u00b8", ordf: "\u00aa", ordm: "\u00ba",
  times: "\u00d7", divide: "\u00f7", frac14: "\u00bc", frac12: "\u00bd", frac34: "\u00be",
  minus: "\u2212", not: "\u00ac", le: "\u2264", ge: "\u2265", ne: "\u2260",
  equiv: "\u2261", sim: "\u223c", asymp: "\u2248", prop: "\u221d", infin: "\u221e",
  radic: "\u221a", ang: "\u2220", and: "\u2227", or: "\u2228", cap: "\u2229",
  cup: "\u222a", int: "\u222b", there4: "\u2234", sum: "\u2211", prod: "\u220f",
  partial: "\u2202", nabla: "\u2207", isin: "\u2208", notin: "\u2209", ni: "\u220b",
  loz: "\u25ca", spades: "\u2660", clubs: "\u2663", hearts: "\u2665", diams: "\u2666",
  check: "\u2713", cross: "\u2717", star: "\u2606",
  larr: "\u2190", uarr: "\u2191", rarr: "\u2192", darr: "\u2193", harr: "\u2194",
  crarr: "\u21b5", lArr: "\u21d0", uArr: "\u21d1", rArr: "\u21d2", dArr: "\u21d3", hArr: "\u21d4",
  Agrave: "\u00c0", Aacute: "\u00c1", Acirc: "\u00c2", Atilde: "\u00c3", Auml: "\u00c4",
  Aring: "\u00c5", AElig: "\u00c6", Ccedil: "\u00c7", Egrave: "\u00c8", Eacute: "\u00c9",
  Ecirc: "\u00ca", Euml: "\u00cb", Igrave: "\u00cc", Iacute: "\u00cd", Icirc: "\u00ce",
  Iuml: "\u00cf", ETH: "\u00d0", Ntilde: "\u00d1", Ograve: "\u00d2", Oacute: "\u00d3",
  Ocirc: "\u00d4", Otilde: "\u00d5", Ouml: "\u00d6", Oslash: "\u00d8", Ugrave: "\u00d9",
  Uacute: "\u00da", Ucirc: "\u00db", Uuml: "\u00dc", Yacute: "\u00dd", THORN: "\u00de",
  agrave: "\u00e0", aacute: "\u00e1", acirc: "\u00e2", atilde: "\u00e3", auml: "\u00e4",
  aring: "\u00e5", aelig: "\u00e6", ccedil: "\u00e7", egrave: "\u00e8", eacute: "\u00e9",
  ecirc: "\u00ea", euml: "\u00eb", igrave: "\u00ec", iacute: "\u00ed", icirc: "\u00ee",
  iuml: "\u00ef", eth: "\u00f0", ntilde: "\u00f1", ograve: "\u00f2", oacute: "\u00f3",
  ocirc: "\u00f4", otilde: "\u00f5", ouml: "\u00f6", oslash: "\u00f8", ugrave: "\u00f9",
  uacute: "\u00fa", ucirc: "\u00fb", uuml: "\u00fc", yacute: "\u00fd", thorn: "\u00fe",
  yuml: "\u00ff", szlig: "\u00df",
};

function decodeEntities(s) {
  if (!s || s.indexOf("&") === -1) return s;
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const cp = parseInt(h, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (m, d) => {
      const cp = Number(d);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, name) =>
      Object.prototype.hasOwnProperty.call(NAMED, name) ? NAMED[name] : m
    );
}

function inlineRender(n, out, depth = 0) {
  if (!n || depth > 200) {
    if (n && n.type === "text") out.push(decodeEntitiesClean(n.data));
    return;
  }
  if (n.type === "text") {
    out.push(decodeEntitiesClean(n.data));
    return;
  }
  if (!isElement(n)) return;
  const name = tagName(n);
  switch (name) {
    case "br":
      out.push(" ");
      return;
    case "a": {
      const href = attr(n, "href");
      const txt = childrenText(n, depth);
      if (!txt) return;
      if (href && !/^(javascript:|mailto:|#)/i.test(href) && href.trim())
        out.push(`[${txt}](${href.trim()})`);
      else out.push(txt);
      return;
    }
    case "img": {
      const src = attr(n, "src");
      const alt = (attr(n, "alt") || "").trim();
      if (src && !/^data:/i.test(src)) out.push(` ![${alt}](${src}) `);
      return;
    }
    case "strong":
    case "b": {
      const t = childrenText(n, depth);
      if (t) out.push(`**${t}**`);
      return;
    }
    case "em":
    case "i": {
      const t = childrenText(n, depth);
      if (t) out.push(`*${t}*`);
      return;
    }
    case "code": {
      const t = childrenText(n, depth);
      if (t) out.push(`\`${t}\``);
      return;
    }
    case "mark":
    case "sup":
    case "sub":
    case "u":
    case "small": {
      const t = childrenText(n, depth);
      if (t) out.push(t);
      return;
    }
    default:
      for (const c of n.children || []) inlineRender(c, out, depth + 1);
  }
}

function inlineText(n, depth = 0) {
  const out = [];
  inlineRender(n, out, depth);
  return out.join("").replace(/\s+/g, " ").trim();
}

// Render a node's children as inline text (used by the inline leaf cases so
// `<strong>bold</strong>`, `<a>link</a>`, `<code>x</code>` etc. keep their text).
function childrenText(n, depth = 0) {
  const out = [];
  for (const c of n.children || []) inlineRender(c, out, depth + 1);
  return out.join("").replace(/\s+/g, " ").trim();
}

let listStack = [];

function renderNode(n, out, depth = 0) {
  if (!n) return;
  if (depth > 200) return;
  if (n.type === "text") {
    const t = decodeEntities(n.data).replace(/\s+/g, " ").trim();
    if (t) out.push(t);
    return;
  }
  if (!isElement(n)) return;
  if (isNoiseElement(n)) return;
  const name = tagName(n);

  if (/^h[1-6]$/.test(name)) {
    const level = Number(name[1]);
    const t = inlineText(n);
    if (t) out.push("\n\n" + "#".repeat(level) + " " + t + "\n");
    return;
  }
  if (name === "p") {
    const t = inlineText(n);
    if (t) out.push("\n\n" + t + "\n");
    return;
  }
  if (name === "blockquote") {
    const inner = [];
    for (const c of n.children || []) renderNode(c, inner, depth + 1);
    const lines = inner.join("").split("\n").filter((l) => l.trim());
    if (lines.length) out.push("\n\n" + lines.map((l) => "> " + l.trim()).join("\n") + "\n");
    return;
  }
  if (name === "pre") {
    let codeText = textOf(n).replace(/\n[ \t]+$/g, "");
    const codeEl = findFirst(n, (c) => isElement(c) && tagName(c) === "code");
    let lang = "";
    if (codeEl && attr(codeEl, "class")) {
      const m = /language-([\w-]+)/.exec(attr(codeEl, "class"));
      if (m) lang = m[1];
    }
    out.push("\n\n```" + lang + "\n" + codeText.replace(/\n+$/, "") + "\n```\n");
    return;
  }
  if (name === "ul" || name === "ol") {
    listStack.push({ type: name, index: 0 });
    const before = out.length;
    for (const c of n.children || []) renderNode(c, out, depth + 1);
    listStack.pop();
    if (out.length === before) return;
    out.push("\n");
    return;
  }
  if (name === "li") {
    if (listStack.length) {
      const top = listStack[listStack.length - 1];
      const marker = top.type === "ol" ? `${++top.index}.` : "-";
      const inner = [];
      for (const c of n.children || []) {
        if (isElement(c) && (tagName(c) === "ul" || tagName(c) === "ol")) renderNode(c, inner, depth + 1);
        else inlineRender(c, inner, depth + 1);
      }
      const txt = inner.join("").replace(/\s+/g, " ").trim();
      if (txt) out.push(`${marker} ${txt}\n`);
    } else {
      const t = inlineText(n);
      if (t) out.push("\n- " + t + "\n");
    }
    return;
  }
  if (name === "hr") {
    out.push("\n\n---\n");
    return;
  }
  if (name === "img") {
    const src = attr(n, "src");
    const alt = (attr(n, "alt") || "").trim();
    if (src && !/^data:/i.test(src)) out.push("\n\n![alt: " + alt + "](" + src + ")\n");
    return;
  }
  if (name === "td" || name === "th") {
    out.push(" " + (inlineText(n) || "") + " |");
    return;
  }
  if (name === "tr") {
    const cells = (n.children || []).filter(
      (c) => isElement(c) && (tagName(c) === "td" || tagName(c) === "th")
    );
    const vals = cells.map((c) => inlineText(c).replace(/\|/g, "\\|"));
    if (vals.length) out.push("\n| " + vals.join(" | ") + " |");
    return;
  }
  if (name === "table") {
    let firstTr = null;
    for (const c of n.children || []) {
      if (isElement(c) && tagName(c) === "tr") {
        firstTr = c;
        break;
      }
    }
    for (const c of n.children || []) renderNode(c, out, depth + 1);
    if (firstTr) {
      const cells = (firstTr.children || []).filter(
        (c) => isElement(c) && (tagName(c) === "td" || tagName(c) === "th")
      );
      if (cells.length) out.push("\n|" + cells.map(() => " --- |").join(""));
    }
    out.push("\n");
    return;
  }
  if (name === "figure") {
    for (const c of n.children || []) renderNode(c, out, depth + 1);
    return;
  }
  if (name === "figcaption") {
    const t = inlineText(n);
    if (t) out.push("\n*" + t + "*\n");
    return;
  }
  if (name === "dl") {
    for (const c of n.children || []) renderNode(c, out, depth + 1);
    return;
  }
  if (name === "dt" || name === "dd") {
    const t = inlineText(n);
    if (t) out.push("\n**" + t + "**\n");
    return;
  }
  for (const c of n.children || []) renderNode(c, out, depth + 1);
}

function nodeToMarkdown(contentNode) {
  listStack = [];
  const out = [];
  renderNode(contentNode, out);
  let md = out.join("");
  md = md.replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trim();
  return md;
}

// ---------- main parse ----------

export function parseArticle(html, baseUrl) {
  const doc = parseDocument(html, { decodeEntities: false });
  const title = extractTitle(doc);
  const author = extractAuthor(doc);
  const publishedAt = extractDate(doc);
  const image = extractImage(doc, baseUrl);
  const description = extractDescription(doc);

  const content = findMainContent(doc);
  let markdown = nodeToMarkdown(content);

  if (title && !markdown.startsWith("# ")) {
    markdown = `# ${title.replace(/\s+/g, " ").trim()}\n\n${markdown}`;
  }

  return {
    title,
    author,
    published_at: publishedAt,
    image,
    description,
    markdown,
    word_count: markdown.split(/\s+/).filter(Boolean).length,
  };
}

// ---------- feed parsing ----------

function stripCdata(s) {
  return String(s == null ? "" : s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function grab(s, regexes) {
  for (const re of regexes) {
    const m = re.exec(s);
    if (m) {
      const v = (m[1] || m[2] || m[3] || "").trim();
      if (v) return decodeEntities(stripCdata(v));
    }
  }
  return null;
}

function normDate(raw) {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? raw : new Date(t).toISOString();
}

function splitFeedItems(xml) {
  if (/<entry[\s>]/i.test(xml)) {
    const items = xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
    return { type: "atom", items };
  }
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  return { type: "rss", items };
}

function parseXmlFeedItem(block, base) {
  const title = grab(block, [/<(?:dc:)?title[^>]*>([\s\S]*?)<\/(?:dc:)?title>/i]);
  let link =
    grab(block, [/<link[^>]*href=["']([^"']+)["']/i]) ||
    grab(block, [/<link[^>]*>([\s\S]*?)<\/link>/i]);
  link = link ? absUrl(link, base) : null;
  const date = grab(block, [
    /<(?:pubdate|dc:date|published|updated|issued|modified)[^>]*>([\s\S]*?)<\/(?:pubdate|dc:date|published|updated|issued|modified)>/i,
  ]);
  const author = grab(block, [
    /<author[^>]*>[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>/i,
    /<(?:dc:creator|creator)[^>]*>([\s\S]*?)<\/(?:dc:creator|creator)>/i,
    /<author[^>]*>([\s\S]*?)<\/author>/i,
  ]);
  const description = grab(block, [
    /<description[^>]*>([\s\S]*?)<\/description>/i,
    /<summary[^>]*>([\s\S]*?)<\/summary>/i,
  ]);
  const contentHtml = grab(block, [
    /<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i,
    /<content[^>]*>([\s\S]*?)<\/content>/i,
  ]);
  const image = grab(block, [
    /<enclosure[^>]*\burl=["']([^"']+)["']/i,
    /<(?:media:content|media:thumbnail|itunes:image)[^>]*(?:url|href)=["']([^"']+)["']/i,
  ]);
  return {
    title,
    link,
    published_at: normDate(date),
    author,
    description,
    content_html: contentHtml,
    image: image ? absUrl(image, base) : null,
  };
}

function parseJsonFeed(text, base) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const feedTitle = data.title || null;
  const items = (data.items || []).map((it) => ({
    title: it.title || null,
    link: absUrl(it.url || it.external_url || null, base),
    published_at: normDate(it.date_published || it.date_modified || null),
    author:
      (it.author && (typeof it.author === "string" ? it.author : it.author.name)) || null,
    description: it.summary || null,
    content_html: it.content_html || null,
    content_text: it.content_text || null,
    image: absUrl(it.image || it.banner_image || null, base),
  }));
  return { feed_title: feedTitle, items };
}

function htmlToText(html) {
  if (!html) return "";
  const doc = parseDocument(html, { decodeEntities: false });
  return textOf(doc).replace(/\s+/g, " ").trim();
}

function summaryArticle(item) {
  const body =
    htmlToText(item.content_html) ||
    htmlToText(item.description) ||
    item.content_text ||
    item.description ||
    "";
  return {
    url: item.link,
    title: item.title,
    author: item.author,
    published_at: item.published_at,
    image: item.image,
    description: item.description,
    markdown:
      (item.title ? `# ${item.title.replace(/\s+/g, " ").trim()}\n\n` : "") + body,
    word_count: body.split(/\s+/).filter(Boolean).length,
    full_text: false,
  };
}

// ---------- SSRF / fetch hardening ----------

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const BLOCKED_HOST_EXACT = new Set([
  "localhost", "metadata", "metadata.google.internal",
]);
const BLOCKED_HOST_SUFFIXES = [
  ".localhost", ".local", ".internal", ".home", ".lan", ".corp", ".test",
  ".example", ".invalid", ".onion",
];

function isIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = [m[1], m[2], m[3], m[4]].map((x) => parseInt(x, 10));
  if (o.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return o;
}

function ipv4Private(o) {
  const [a, b, c, d] = o;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv6Private(addr) {
  const a = addr.toLowerCase();
  if (a === "::" || a === "::1") return true;
  if (/^fe[89ab]/.test(a)) return true;
  if (/^f[cd]/.test(a)) return true;
  if (/^ff/.test(a)) return true;
  if (a.startsWith("::ffff:")) return true;
  if (a.includes("2001:db8")) return true;
  return false;
}

function intToIPv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function hostBlocked(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (/^\d+$/.test(h)) {
    const n = Number(h);
    if (n <= 0xffffffff) return ipv4Private(intToIPv4(n));
    return true;
  }
  const v4 = isIPv4(h);
  if (v4) return ipv4Private(v4);
  if (h.includes(":")) return ipv6Private(h);
  if (!h.includes(".")) return true;
  if (BLOCKED_HOST_EXACT.has(h)) return true;
  for (const s of BLOCKED_HOST_SUFFIXES) if (h.endsWith(s)) return true;
  return false;
}

function validateTarget(raw) {
  const text = String(raw || "").trim();
  if (!text) throw httpError(400, "Missing URL.");
  let u;
  try {
    u = new URL(text);
  } catch {
    throw httpError(400, "Invalid URL.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw httpError(400, "Only http/https URLs are allowed.");
  if (u.username || u.password)
    throw httpError(400, "URLs with embedded credentials are not allowed.");
  if (hostBlocked(u.hostname))
    throw httpError(403, "Refusing to fetch this address (private, link-local or internal network).");
  return u;
}

async function fetchRaw(rawUrl, kinds) {
  let current = validateTarget(rawUrl);
  let resp;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    resp = await fetch(current.toString(), {
      method: "GET",
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/xml,application/json,application/feed+json,application/rss+xml,application/atom+xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (!loc) break;
      if (hop === MAX_REDIRECTS) throw httpError(502, "Too many redirects.");
      let next;
      try {
        next = new URL(loc, current);
      } catch {
        break;
      }
      current = validateTarget(next.toString());
      continue;
    }
    break;
  }
  if (resp.status >= 400) throw httpError(502, "Upstream returned HTTP " + resp.status);
  const contentType = resp.headers.get("content-type") || "";
  const okType = kinds.split("|").some((k) => contentType.includes(k));
  if (!okType) throw httpError(415, "Unexpected content-type: " + contentType);
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_BYTES) throw httpError(413, "Response too large (> 5 MB).");
  return {
    body: new TextDecoder("utf-8").decode(buf),
    finalUrl: current.toString(),
    contentType,
  };
}

async function extractOne(rawUrl) {
  const r = await fetchRaw(rawUrl, "html|text/plain");
  return { article: parseArticle(r.body, r.finalUrl), finalUrl: r.finalUrl };
}

// ---------- worker ----------

const SECRET_HEADER = "x-inducive-feedline-secret";
const FETCH_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 5;
const STORE_URL = "https://api.market/store/inducive/feedline";

function safeEqual(a, b) {
  const la = a.length, lb = b.length;
  let diff = la ^ lb;
  const max = Math.max(la, lb);
  for (let i = 0; i < max; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function infoPayload(origin) {
  return json({
    name: "Feedline API",
    description:
      "Batch article extraction + RSS/Atom/JSON-Feed ingestion for newsletter and feed pipelines: title, author, date, image and clean Markdown body in one call.",
    gateway: STORE_URL,
    endpoints: {
      "/extract": { method: "POST", body: { urls: ["https://..."] } },
      "/feed": { method: "POST", body: { feed: "https://example.com/feed.xml" } },
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return json({ ok: true });

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "feedline" });
    }

    const secret = (env && (env.GATEWAY_SECRET || "")) || "";
    const provided = request.headers.get(SECRET_HEADER) || "";
    if (!secret || !provided || !safeEqual(provided, secret)) {
      return json({ error: "Use this API through " + STORE_URL }, 401, 0);
    }

    if (request.method === "GET") return infoPayload(url.origin);
    if (request.method !== "POST")
      return json({ error: "Method not allowed. Use POST." }, 405, 0);

    let body;
    const ct = request.headers.get("content-type") || "";
    try {
      body = ct.includes("application/json")
        ? await request.json()
        : Object.fromEntries(await request.formData());
    } catch {
      body = {};
    }
    body = body && typeof body === "object" ? body : {};

    if (url.pathname === "/extract") return handleExtract(body);
    if (url.pathname === "/feed") return handleFeed(body);
    return json({ error: "Unknown endpoint. Use /extract or /feed." }, 404, 0);
  },
};

async function handleExtract(body) {
  let urls = [];
  if (Array.isArray(body.urls)) urls = body.urls.map((u) => String(u).trim()).filter(Boolean);
  else if (body.url) urls = [String(body.url).trim()].filter(Boolean);
  if (!urls.length) return json({ error: 'Missing "urls" (array) or "url".' }, 400, 0);
  if (urls.length > MAX_URLS) {
    return json({ error: `At most ${MAX_URLS} URLs per call.` }, 400, 0);
  }

  const articles = [];
  const errors = [];
  for (const u of urls) {
    try {
      const { article, finalUrl } = await extractOne(u);
      articles.push({ url: finalUrl, ...article });
    } catch (e) {
      errors.push({ url: u, error: e && e.message ? e.message : String(e), status: (e && e.status) || 502 });
    }
  }

  return json(
    { urls_requested: urls.length, articles, articles_count: articles.length, errors },
    200,
    articles.length
  );
}

async function handleFeed(body) {
  let feeds = [];
  if (Array.isArray(body.feeds)) feeds = body.feeds.map((f) => String(f).trim()).filter(Boolean);
  else if (body.feed) feeds = [String(body.feed).trim()].filter(Boolean);
  if (!feeds.length) return json({ error: 'Missing "feed" or "feeds".' }, 400, 0);
  if (feeds.length > MAX_FEEDS) {
    return json({ error: `At most ${MAX_FEEDS} feeds per call.` }, 400, 0);
  }

  const articles = [];
  const errors = [];
  const feedSummaries = [];
  let budget = MAX_TOTAL_ITEMS;

  for (const feedUrl of feeds) {
    let raw;
    try {
      raw = await fetchRaw(feedUrl, "xml|json|html|text/plain|rss|atom");
    } catch (e) {
      errors.push({ feed: feedUrl, error: e && e.message ? e.message : String(e), status: (e && e.status) || 502 });
      continue;
    }

    let items = null;
    let feedTitle = null;
    if (raw.contentType.includes("json") || raw.body.trim().startsWith("{")) {
      const jf = parseJsonFeed(raw.body, raw.finalUrl);
      if (jf) {
        items = jf.items;
        feedTitle = jf.feed_title;
      }
    }
    if (!items) {
      const parsed = splitFeedItems(raw.body);
      items = parsed.items.map((b) => parseXmlFeedItem(b, raw.finalUrl));
      feedTitle = grab(raw.body, [/<(?:dc:)?title[^>]*>([\s\S]*?)<\/(?:dc:)?title>/i]) || null;
    }

    const seen = new Set();
    const feedItems = [];
    for (const it of items) {
      if (feedItems.length >= MAX_ITEMS_PER_FEED) break;
      const key = it.link || (it.title + (it.published_at || ""));
      if (seen.has(key)) continue;
      seen.add(key);
      feedItems.push(it);
    }
    feedSummaries.push({ feed: feedUrl, title: feedTitle, item_count: feedItems.length });

    for (const it of feedItems) {
      if (budget <= 0) break;
      if (it.link) {
        budget--;
        try {
          const r = await fetchRaw(it.link, "html|text/plain");
          const article = parseArticle(r.body, r.finalUrl);
          articles.push({
            feed: feedUrl,
            url: r.finalUrl,
            title: article.title || it.title,
            author: article.author || it.author,
            published_at: article.published_at || it.published_at,
            image: article.image || it.image,
            description: article.description || it.description || null,
            markdown: article.markdown,
            word_count: article.word_count,
            full_text: true,
          });
        } catch (e) {
          articles.push({ feed: feedUrl, ...summaryArticle(it) });
          errors.push({ feed: feedUrl, url: it.link, error: e && e.message ? e.message : String(e), status: (e && e.status) || 502 });
        }
      } else {
        budget--;
        articles.push({ feed: feedUrl, ...summaryArticle(it) });
      }
    }
  }

  const billed = articles.filter((a) => a.full_text !== false).length;
  return json(
    { feeds_requested: feeds.length, feeds: feedSummaries, articles, articles_count: articles.length, errors },
    200,
    billed
  );
}
