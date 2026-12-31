import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { observed, type Observation, type Rule } from "./report.js";
import type { Resource } from "./network.js";

export const htmlRules: Rule[] = ["robots-noindex", "title", "meta-description", "canonical", "structured-data"];

function attr(node: Tree.Element, name: string) { return node.attrs.find(a => a.name === name)?.value ?? ""; }
function text(node: Tree.Element) { return node.childNodes.map(n => "value" in n ? n.value : "").join("").trim(); }

function googleHeaderDirectives(raw: string) {
  let scope = "*";
  const active: string[] = [];
  for (const part of raw.split(",")) {
    const match = part.trim().match(/^([a-z][\w-]*)\s*:\s*(.*)$/i);
    // Parameterized directives such as max-snippet: do not introduce an agent scope.
    const scoped = match && !/^(?:max-(?:snippet|image-preview|video-preview)|unavailable_after)$/i.test(match[1]);
    if (scoped) scope = match[1].toLowerCase();
    if (scope === "*" || scope === "googlebot") active.push(scoped ? match[2] : part);
  }
  return active;
}

export function indexDirectives(page: Resource, expectIndexable: boolean, robotMeta: Tree.Element[] = []) {
  const header = page.headers["x-robots-tag"];
  const headers = header === undefined ? [] : Array.isArray(header) ? header : [header];
  const directives = [...robotMeta.map(n => attr(n, "content")), ...headers.flatMap(googleHeaderDirectives)];
  const restricted = directives.some(v => /(?:^|[\s,])(?:noindex|none)(?:[\s,]|$)/i.test(v));
  const evidence = [...headers.map(v => "X-Robots-Tag: " + v), ...robotMeta.map(n => attr(n, "name") + ": " + attr(n, "content"))];
  return observed("robots-noindex", restricted ? (expectIndexable ? "failed" : "not_applicable") : "passed", page.url,
    restricted ? "An observed directive prohibits Google Search indexing." : "No applicable noindex or none directive was observed.", ...evidence);
}

export function inspectHtml(page: Resource, expectIndexable: boolean): { checks: Observation[]; markdownUrl?: string } {
  const url = page.url;
  const doc = parse(page.body);
  const head = doc.childNodes.find(n => "tagName" in n && n.tagName === "html") as Tree.Element | undefined;
  const headTags = (head?.childNodes.find(n => "tagName" in n && n.tagName === "head") as Tree.Element | undefined)
    ?.childNodes.filter((n): n is Tree.Element => "tagName" in n) ?? [];
  const meta = headTags.filter(n => n.tagName === "meta");
  const titles = headTags.filter(n => n.tagName === "title").map(text);
  const descriptions = meta.filter(n => attr(n, "name").trim().toLowerCase() === "description").map(n => attr(n, "content"));
  function single(id: "title" | "meta-description", values: string[]) {
    return observed(id, values.length === 1 && values[0].trim() ? "passed" : "failed", url,
      values.length + " " + (id === "title" ? "title element(s)" : "meta description element(s)") + " in head.", ...values);
  }
  const robotMeta: Tree.Element[] = [];


  const links = headTags.filter(n => n.tagName === "link" && attr(n, "rel").toLowerCase().split(/\s+/).includes("canonical")).map(n => attr(n, "href"));
  let base = url;
  const baseTag = headTags.find(n => n.tagName === "base" && attr(n, "href"));
  if (baseTag) { try { base = new URL(attr(baseTag, "href"), url).href; } catch { /* HTML falls back to document URL. */ } }
  const canonicals = links.map(value => ({ value, base, source: "link" }));
  const alternate = headTags.find(n => n.tagName === "link" && attr(n, "rel").toLowerCase().split(/\s+/).includes("alternate")
    && attr(n, "type").trim().toLowerCase() === "text/markdown" && attr(n, "href"));
  let markdownUrl: string | undefined;
  if (alternate) { try { markdownUrl = new URL(attr(alternate, "href"), base).href; } catch { /* Invalid link. */ } }
  for (const match of String(page.headers.link ?? "").matchAll(/<([^>]*)>\s*((?:;[^,<>]*)*)/g)) {
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,]+))/i.exec(match[2]);
    const rels = (rel?.[1] ?? rel?.[2] ?? "").toLowerCase().split(/\s+/);
    if (rels.includes("canonical")) canonicals.push({ value: match[1], base: url, source: "Link header" });
    if (!markdownUrl && rels.includes("alternate") && /;\s*type\s*=\s*"?text\/markdown"?(?:\s*;|\s*$)/i.test(match[2])) {
      try { markdownUrl = new URL(match[1], url).href; } catch { /* Invalid link. */ }
    }
  }
  const targets = canonicals.map(({ value, base }) => {
    try { const target = new URL(value, base); return value.trim() && /^https?:$/.test(target.protocol) ? target.href : ""; } catch { return ""; }
  });
  const invalid = targets.includes("") || new Set(targets).size > 1;
  const canonical = observed("canonical", invalid ? "failed" : targets.length ? "passed" : "optional", url,
    invalid ? "Invalid or conflicting canonical targets." : targets.length ? "Declared canonical target: " + targets[0] : "No canonical declared.",
    ...canonicals.map(c => c.source + ": " + c.value));

  const stack: Tree.Node[] = [doc];
  let blocks = 0, malformed = 0;
  while (stack.length) {
    const node = stack.pop()!;
    if ("tagName" in node && node.tagName === "meta" && /^(robots|googlebot)$/i.test(attr(node, "name").trim())) robotMeta.push(node);
    if ("tagName" in node && node.tagName === "script" && attr(node, "type").trim().toLowerCase() === "application/ld+json") {
      blocks++;
      try {
        const value = JSON.parse(text(node));
        if (value === null || typeof value !== "object") malformed++;
      } catch { malformed++; }
    }
    if ("childNodes" in node) for (const child of node.childNodes) stack.push(child);
  }
  const structured = observed("structured-data", malformed ? "failed" : blocks ? "passed" : "optional", url,
    blocks + " JSON-LD block(s), " + malformed + " malformed or non-object/array. This checks JSON syntax and top-level shape.");
  return { checks: [indexDirectives(page, expectIndexable, robotMeta), single("title", titles), single("meta-description", descriptions), canonical, structured], markdownUrl };
}
