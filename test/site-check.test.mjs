import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { checkPage } from "../dist/site-check/scan.js";
import { compare, snapshot, markdown, handoff, rules } from "../dist/site-check/report.js";
import { publicAddress, publicUrl, readPublic } from "../dist/site-check/network.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/deployment.json", import.meta.url)));
const result = (url, body, type = "text/html", status = 200, headers = {}) =>
  ({ url: url.href, body, status, headers: { "content-type": type, ...headers } });
function deployment(stage, override) {
  const requests = [];
  const read = async (url, accept) => {
    requests.push([url.href, accept]);
    const change = override?.(url, accept);
    if (change) return change;
    if (url.pathname === "/robots.txt") return result(url, fixture.robots, "text/plain");
    if (url.pathname === "/sitemap.xml") return result(url, fixture.sitemap, "text/xml");
    if (url.pathname.endsWith(".md")) return result(url, fixture.markdown, "text/markdown");
    return result(url, fixture[stage]);
  };
  return { requests, scan: (expect = true) => checkPage(fixture.url, expect, read) };
}
const byId = (value, id) => value.checks.find(check => check.id === id);
const change = (value, id) => value.changes.find(row => row.id === id).outcome;

test("an independent read verifies the deployed directive and Markdown alternate", async () => {
  const first = deployment("before"), second = deployment("after");
  const before = snapshot.parse(await first.scan()), after = snapshot.parse(await second.scan());
  const diff = compare(JSON.parse(JSON.stringify(before)), after);
  assert.deepEqual(before.checks.map(c => c.id).sort(), Object.keys(rules).sort());
  assert.deepEqual(first.requests, second.requests);
  assert.equal(first.requests.length, 5);
  assert.equal(change(diff, "robots-noindex"), "resolved");
  assert.equal(change(diff, "canonical"), "unchanged");
  assert.equal(change(diff, "markdown"), "unchanged");
  assert.equal(byId(after, "markdown").source, "https://launch.example/services.md");
  assert.equal(byId(after, "structured-data").status, "optional");
  assert.match(markdown(diff), /robots: noindex/);
  assert.match(markdown(diff), /robots: index, follow/);
  assert(markdown(diff).indexOf("Search indexing directive · resolved") < markdown(diff).indexOf("Unchanged checks"));
  assert.equal(new URL(handoff(before, "robots-noindex")).searchParams.get("url"), fixture.url);
  assert.throws(() => handoff(after, "robots-noindex"));
});
test("changed observations, scope, versions, methods and missing data remain distinct", async () => {
  const before = await deployment("before").scan(), after = await deployment("after").scan();
  assert.equal(change(compare(after, before), "robots-noindex"), "introduced");
  assert.equal(change(compare(before, before), "robots-noindex"), "persistent");
  before.scannerVersion = "0.4.0";
  assert.equal(change(compare(before, after), "robots-noindex"), "resolved");
  byId(after, "robots-noindex").method++;
  assert.equal(change(compare(before, after), "robots-noindex"), "incomparable");
  after.checks.pop();
  assert.equal(change(compare(before, after), "markdown"), "incomparable");
  after.finalUrl += "&changed=1";
  assert.equal(change(compare(before, after), "title"), "incomparable");
  assert.throws(() => compare(before, { ...after, url: after.url + "&different=1" }));
  assert.throws(() => compare(before, { ...after, expectIndexable: false }));
  assert.throws(() => snapshot.parse({ ...before, schemaVersion: 2 }));
  assert.throws(() => snapshot.parse({ ...before, checks: [...before.checks, before.checks[0]] }));
});
test("a failed read cannot resolve a finding or pass a dependent check", async () => {
  const after = await deployment("after", url => url.pathname === "/services/" && result(url, "", "text/html", 503)).scan();
  const before = await deployment("before", url => url.pathname === "/services/" &&
    result(url, fixture.before.replace(/<meta name="description"[^>]*>/, ""))).scan();
  assert.equal(change(compare(before, after), "robots-noindex"), "unavailable");
  assert.equal(byId(after, "title").status, "unavailable");
  const report = markdown(compare(before, after));
  const summary = report.split("## Recommended next steps")[0];
  assert.match(summary, /7 couldn't be verified/);
  assert.match(summary, /Last known findings awaiting recheck\*\* · Search indexing directive, Meta description/);
  assert.doesNotMatch(summary, /0 resolved|0 new issues|0 still open/);
  assert.match(report, /Coverage is incomplete/);
  assert.match(report, /retry the same URL/);
  assert.doesNotMatch(report, /remove the applicable noindex directive/);
  assert.match(report, /Server unavailable \(HTTP 503\)/);
});

test("Markdown leads with findings and prioritized steps while leaving JSON snapshots intact", async () => {
  const description = /<meta name="description"[^>]*>/;
  const before = await deployment("before", url => url.pathname === "/services/" && result(url, fixture.before.replace(description, ""))).scan();
  const after = await deployment("after", url => url.pathname === "/services/" && result(url,
    fixture.after.replace(description, "<title>Services preview</title>"))).scan();
  const baseline = JSON.parse(JSON.stringify(before));
  assert.deepEqual(snapshot.parse(baseline), before);
  const scan = markdown(before);
  assert.match(scan, /\*\*8 passed · 2 findings · 1 optional\*\*/);
  assert(scan.indexOf("remove the applicable noindex directive") < scan.indexOf("Add or keep one non-empty meta description"));
  assert(!markdown(await deployment("before").scan(false)).includes("remove the applicable noindex directive"));
  const diff = compare(baseline, after);
  const report = markdown(diff);
  assert.match(report, /\*\*1 resolved · 1 new issue · 1 still open\*\*/);
  assert.match(report, /\*\*Resolved\*\* · Search indexing directive/);
  assert.match(report, /\*\*New issues\*\* · Page title/);
  assert.match(report, /\*\*Still open\*\* · Meta description/);
  assert(report.indexOf("## Recommended next steps") < report.indexOf("**Detailed evidence**"));
  assert.match(report, /2 title element\(s\) in head\.\n  - Services\n  - Services preview/);
  assert.deepEqual(before, baseline);
  assert.deepEqual(diff, compare(baseline, after));
});
test("reports the affected check when verification has a failure and incomplete coverage", async () => {
  const before = await deployment("after").scan();
  const after = await deployment("after", url => {
    if (url.pathname === "/sitemap.xml") return result(url, "", "text/xml", 503);
    if (url.pathname === "/services/") return result(url, fixture.after.replace("</head>", "<title>Duplicate</title></head>"));
  }).scan();
  const summary = markdown(compare(before, after)).split("## Recommended next steps")[0];
  assert.match(summary, /1 new issue · 1 couldn't be verified/);
  assert.match(summary, /Checks awaiting recheck\*\* · Sitemap discovery/);
});
test("respect scanner denial, unknown robots policy, request delay and separate crawler identities", async () => {
  for (const [body, code] of [["User-agent: *\nDisallow: /\n", 200], ["", 403], ["", 503], ["User-agent: *\nCrawl-delay: 180\n", 200]]) {
    const check = deployment("after", url => url.pathname === "/robots.txt" && result(url, body, "text/plain", code));
    const report = await check.scan();
    assert.equal(byId(report, "page-access").status, "unavailable");
    assert.equal(check.requests.length, 1);
  }
  const check = deployment("after", url => url.pathname === "/robots.txt" && result(url, "User-agent: OAI-SearchBot\nDisallow: /services/\n", "text/plain"));
  const report = await check.scan();
  assert.equal(byId(report, "googlebot-access").status, "passed");
  assert.equal(byId(report, "ai-search-access").status, "failed");
  assert.match(byId(report, "ai-search-access").evidence.join(" "), /Disallow: \/services\//);
});
test("validates redirect scope and enforces robots rules on a redirect target", async () => {
  for (const target of ["https://other.example/page", "http://launch.example/page", "/private"]) {
    const check = deployment("after", url => {
      if (url.pathname === "/robots.txt") return result(url, "User-agent: *\nDisallow: /private", "text/plain");
      if (url.pathname === "/services/") return result(url, "", "text/html", 302, { location: target });
    });
    assert.equal(byId(await check.scan(), "page-access").status, "unavailable");
    assert(!check.requests.some(([url]) => url === target || url.endsWith("/private")));
  }
});
test("honors header scope, HTML entities, intentional noindex, syntax and conflicting canonicals", async () => {
  const check = (header, extra = "") => deployment("after", url => url.pathname === "/services/" && result(url,
    fixture.after.replace("</head>", extra + "</head>"), "text/html", 200, { "x-robots-tag": header }));
  assert.equal(byId(await check("otherbot: noindex, nofollow").scan(), "robots-noindex").status, "passed");
  assert.equal(byId(await check(["otherbot: noindex", "noindex"]).scan(), "robots-noindex").status, "failed");
  assert.equal(byId(await check("googlebot: none").scan(false), "robots-noindex").status, "not_applicable");
  const report = await check("", '<link rel="canonical" href="/other"><script type="application/ld+json">{oops}</script>').scan();
  assert.equal(byId(report, "canonical").status, "failed");
  assert.equal(byId(report, "structured-data").status, "failed");
  const bodyMeta = deployment("after", url => url.pathname === "/services/" && result(url, fixture.after.replace("</body>", '<meta name="robots" content="noindex"></body>')));
  assert.equal(byId(await bodyMeta.scan(), "robots-noindex").status, "failed");
});
test("Markdown negotiates, checks advertised alternates, and reports inaccessible or invalid representations", async () => {
  const run = async (fn) => byId(await deployment("after", fn).scan(), "markdown");
  assert.equal((await run((u, a) => a === "text/markdown" && result(u, "# Services", "text/markdown"))).status, "passed");
  assert.equal((await run(u => u.pathname.endsWith(".md") && result(u, "", "text/html", 404))).status, "failed");
  assert.equal((await run(u => u.pathname.endsWith(".md") && result(u, "<html>bad</html>", "text/markdown"))).status, "unavailable");
  assert.equal((await run((u, a) => a === "text/markdown" && u.pathname === "/services/" && result(u, "", "text/html", 406))).status, "passed");
});
test("secondary resources stay on the requested public site", async () => {
  const external = "https://assets.example";
  const testPage = deployment("after", (url, accept) => {
    if (url.pathname === "/robots.txt") return result(url, "User-agent: *\nSitemap: " + external + "/sitemap.xml", "text/plain");
    if (url.pathname === "/services/") return result(url, fixture.after.replace("/services.md", external + "/services.md"));
  });
  const report = await testPage.scan();
  assert.equal(byId(report, "sitemap").status, "unavailable");
  assert.equal(byId(report, "markdown").status, "unavailable");
  assert(testPage.requests.every(([url]) => new URL(url).origin === new URL(fixture.url).origin));
});
test("refuses DNS answers that include a private address before opening the request", async t => {
  const lookup = t.mock.method(dns, "lookup", async () => [
    { address: "8.8.8.8", family: 4 }, { address: "192.168.1.1", family: 4 },
  ]);
  const request = t.mock.method(https, "request", () => assert.fail("A refused DNS result must not open a request."));
  syncBuiltinESMExports();
  try {
    await assert.rejects(readPublic(new URL(fixture.url), "text/html", Date.now() + 2000), /resolve exclusively to public addresses/);
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(request.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
test("only public HTTP addresses are accepted and non-HTML metadata is not applicable", async () => {
  for (const url of ["file:///doc", "https://localhost", "https://127.0.0.1", "https://[::1]", "https://name:pwd@example.com", "https://example.com:3000", "http://machine.local"]) {
    assert.throws(() => publicUrl(url));
  }
  assert(!publicAddress("192.168.1.1"));
  assert(!publicAddress("::ffff:127.0.0.1"));
  assert(publicAddress("8.8.8.8"));
  const report = await deployment("after", u => u.pathname === "/services/" && result(u, "data", "application/pdf", 200, { "x-robots-tag": "noindex" })).scan();
  assert.equal(byId(report, "title").status, "not_applicable");
  assert.equal(byId(report, "robots-noindex").status, "failed");
});
test("Markdown evidence cannot create links, HTML or headings supplied by a website", async () => {
  const page = await deployment("after").scan();
  byId(page, "title").evidence = ["<img src=x> ![open](https://other.example/)\n# pretend"];
  const output = markdown(page);
  assert(!output.includes("<img"));
  assert(!output.includes("![open]"));
  assert(!output.includes("\n# pretend"));
  assert(output.includes("&lt;img"));
});

test("review links preserve safe variants and refuse private or ambiguous targets", async () => {
  const before = await deployment("before").scan();
  const base = "https://launch.example/";
  const link = url => handoff({ ...before, url }, "robots-noindex");
  for (const suffix of ["?signature=abc", "?email=me%40example.org", "?lang=en&lang=fr",
    "?locale=secret123456", "share/bearer", "r/site-0123456789", "%2572/view", "user%40example.org", "#token", "?next=https://example.com"]) {
    assert.throws(() => link(base + suffix), /Keep this URL local/);
  }
  const page = base + "?page=2&lang=en-US";
  assert.equal(new URL(link(page)).searchParams.get("url"), page);
});
