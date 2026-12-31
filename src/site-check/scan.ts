import robotsParser from "robots-parser";
import { SaxesParser } from "saxes";
import { setTimeout as delay } from "node:timers/promises";
import { version } from "../version.js";
import { publicUrl, readPublic, sameWebsite, scannerAgent, type ReadResource, type Resource } from "./network.js";
import { indexDirectives, inspectHtml, htmlRules } from "./html.js";
import { observed, type Observation, type Snapshot } from "./report.js";

type Policy = { file: Resource; rules?: ReturnType<typeof robotsParser> };
const message = (error: unknown) => error instanceof Error ? error.message : "Public request unavailable.";
const httpStatus = (r: Resource) => r.error || "HTTP " + r.status;
const success = (r: Resource) => !r.error && r.status >= 200 && r.status < 300;
const contentType = (r: Resource) => (r.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
const unavailable = (url: URL, reason: string): Resource => ({ url: url.href, status: 0, headers: {}, body: "", error: reason });

class PublicVisit {
  private readonly policies = new Map<string, Policy>();
  private readonly nextRequest = new Map<string, number>();
  private readonly deadline = Date.now() + 25000;
  private requests = 0;
  constructor(private readonly root: URL, private readonly read: ReadResource) {}

  async policy(url: URL): Promise<Policy> {
    const cached = this.policies.get(url.origin);
    if (cached) return cached;
    const path = new URL("/robots.txt", url);
    const file = await this.fetch(path, "text/plain,*/*;q=0.1", true);
    const missing = !file.error && [404, 410].includes(file.status);
    const isPlain = success(file) && !/^\s*</.test(file.body) && !file.body.includes("\0")
      && (!contentType(file) || contentType(file) === "text/plain" || /^(?:\s*#|\s*(?:user-agent|sitemap|disallow|allow)\s*:)/im.test(file.body));
    const policy: Policy = { file };
    if (missing || isPlain) {
      policy.rules = robotsParser(path.href, missing ? "" : file.body);
      const ms = (policy.rules.getCrawlDelay(scannerAgent) ?? 0) * 1000;
      if (ms > 0) this.nextRequest.set(url.origin, Date.now() + ms);
    }
    this.policies.set(url.origin, policy);
    return policy;
  }

  async fetch(start: URL, accept: string, robots = false): Promise<Resource> {
    let url = start;
    for (let hop = 0; hop <= 3; hop++) {
      try {
        publicUrl(url.href);
        if (!sameWebsite(this.root, url)) return unavailable(url, "Outside the requested website or an HTTPS downgrade.");
        // Keep robots redirects within this origin. Ambiguous policy is reported as unavailable.
        if (robots && url.origin !== start.origin) return unavailable(start, "Robots policy redirects to another origin.");
        if (!robots) {
          const policy = await this.policy(url);
          if (!policy.rules) return unavailable(url, "Robots policy unavailable: " + httpStatus(policy.file));
          if (policy.rules.isAllowed(url.href, scannerAgent) !== true) return unavailable(url, "The site's robots policy disallows this request for " + scannerAgent + ".");
          const wait = (this.nextRequest.get(url.origin) ?? 0) - Date.now();
          if (wait > 0 && Date.now() + wait >= this.deadline) return unavailable(url, "Robots crawl delay exceeds this check's time limit.");
          if (wait > 0) await delay(wait);
          this.nextRequest.set(url.origin, Date.now() + (policy.rules.getCrawlDelay(scannerAgent) ?? 0) * 1000);
        }
        if (Date.now() >= this.deadline || ++this.requests > 12) return unavailable(url, "Website check request or time limit reached.");
        const result = await this.read(url, accept, this.deadline);
        if (result.headers["cf-mitigated"] === "challenge" || [401, 403, 429].includes(result.status)) return { ...result, error: "Access restricted (HTTP " + result.status + ")." };
        if (result.status >= 500) return { ...result, error: "Server unavailable (HTTP " + result.status + ")." };
        if (![301, 302, 303, 307, 308].includes(result.status)) return result;
        if (!result.headers.location) return unavailable(url, "Redirect has no Location.");
        const next = publicUrl(new URL(result.headers.location, url).href);
        if (!sameWebsite(url, next)) return unavailable(url, "Redirect leaves the requested website or downgrades HTTPS.");
        url = next;
      } catch (err) { return unavailable(url, message(err)); }
    }
    return unavailable(url, "Redirect limit exceeded.");
  }
}

function sitemapCheck(file: Resource) {
  if (!success(file)) return observed("sitemap", !file.error && [404, 410].includes(file.status) ? "optional" : "unavailable", file.url, httpStatus(file));
  let root: string | undefined;
  try {
    const parser = new SaxesParser({ xmlns: true });
    parser.on("doctype", () => { throw new Error("Sitemap has a doctype."); });
    parser.on("opentag", tag => { root ??= tag.local; });
    parser.write(file.body).close();
  } catch { return observed("sitemap", "unavailable", file.url, "The sampled resource could not be read as sitemap XML."); }
  return observed("sitemap", root === "urlset" || root === "sitemapindex" ? "passed" : "unavailable", file.url,
    "Sampled XML root: " + (root ?? "empty") + ". Sitemap membership was not checked.");
}

export async function checkPage(input: string, expectIndexable = true, read: ReadResource = readPublic): Promise<Snapshot> {
  const url = publicUrl(input);
  const visit = new PublicVisit(url, read);
  const page = await visit.fetch(url, "text/html,application/xhtml+xml;q=0.9");
  const final = new URL(page.url);
  const policy = await visit.policy(final);
  const checks: Observation[] = [];
  const hasPage = success(page) && !!page.body.trim();
  checks.push(observed("page-access", hasPage ? "passed" : !page.error && [404, 410].includes(page.status) ? "failed" : "unavailable",
    page.url, httpStatus(page), "Content-Type: " + (contentType(page) || "unspecified")));
  checks.push(observed("robots-file", policy.rules ? (success(policy.file) ? "passed" : "optional") : "unavailable",
    policy.file.url, httpStatus(policy.file), policy.rules ? "Crawl policy evaluated for this URL." : "Crawl policy could not be established."));
  for (const [id, agent] of [["googlebot-access", "Googlebot"], ["ai-search-access", "OAI-SearchBot"]] as const) {
    const allowed = policy.rules?.isAllowed(final.href, agent);
    const line = policy.rules?.getMatchingLineNumber(final.href, agent);
    const directive = line && line > 0 ? policy.file.body.split(/\r?\n/)[line - 1] : undefined;
    checks.push(observed(id, allowed === undefined ? "unavailable" : allowed ? "passed" : expectIndexable ? "failed" : "not_applicable",
      policy.file.url, agent + " · " + (allowed === undefined ? "Policy unknown" : allowed ? "Allowed by robots policy" : "Disallowed by robots policy"),
      "Path checked: " + final.pathname + final.search, ...(directive ? ["Line " + line + ": " + directive] : [])));
  }
  const html = ["text/html", "application/xhtml+xml"].includes(contentType(page));
  const inspected = hasPage && html ? inspectHtml(page, expectIndexable) : undefined;
  if (inspected) checks.push(...inspected.checks);
  else for (const id of htmlRules) {
    if (hasPage && id === "robots-noindex") checks.push({ ...indexDirectives(page, expectIndexable), method: 2 });
    else checks.push(observed(id, hasPage ? "not_applicable" : "unavailable", page.url, hasPage ? "Representation is not HTML." : httpStatus(page)));
  }

  const declared = policy.rules?.getSitemaps() ?? [];
  let sitemap: URL | undefined;
  for (const item of declared) {
    try { const candidate = publicUrl(item); if (sameWebsite(final, candidate)) { sitemap = candidate; break; } } catch { /* Unusable declaration. */ }
  }
  if (declared.length && !sitemap) checks.push(observed("sitemap", "unavailable", policy.file.url, "No same-site public sitemap among declarations.", ...declared.slice(0, 3)));
  else checks.push(sitemapCheck(await visit.fetch(sitemap ?? new URL("/sitemap.xml", final), "application/xml,text/xml;q=0.9")));
  if (hasPage && html) {
    let md = await visit.fetch(final, "text/markdown");
    let probe = "GET with Accept: text/markdown";
    if ((success(md) || (!md.error && [404, 406, 410].includes(md.status))) && contentType(md) !== "text/markdown"
        && inspected?.markdownUrl && inspected.markdownUrl !== final.href) {
      try {
        const alternate = publicUrl(inspected.markdownUrl);
        probe = "Declared alternate: " + alternate.href;
        md = await visit.fetch(alternate, "text/markdown");
      } catch { md = unavailable(final, "The declared Markdown alternate is not a supported public URL."); }
    }
    const mime = contentType(md);
    const actual = mime === "text/markdown" && !!md.body.trim() && !/^\s*(?:<!doctype\s+html|<html\b)/i.test(md.body);
    const absent = (success(md) && ["text/html", "application/xhtml+xml"].includes(mime)) || (!md.error && [404, 406, 410].includes(md.status));
    checks.push(observed("markdown", actual && success(md) ? "passed" : absent ? (probe.startsWith("Declared") ? "failed" : "optional") : "unavailable", md.url,
      probe, httpStatus(md), "Content-Type: " + (mime || "unspecified")));
  } else checks.push(observed("markdown", hasPage ? "not_applicable" : "unavailable", page.url, "A public HTML page was unavailable for negotiation."));
  return { schemaVersion: 1, scannerVersion: version, checkedAt: new Date().toISOString(), url: url.href, finalUrl: final.href, expectIndexable, checks };
}
