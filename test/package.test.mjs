import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createEzStatsServer } from "../dist/server.js";
import { version } from "../dist/version.js";

const bin = fileURLToPath(new URL("../dist/stdio.js", import.meta.url));
test("the packaged stdio entry point starts without an account and advertises the launch skill", async () => {
  const client = new Client({ name: "site-check-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin], env: { PATH: process.env.PATH || "", EZSTATS_ALLOW_PROVISIONING: "false" } });
  try {
    await client.connect(transport);
    const found = (await client.listTools()).tools;
    assert.deepEqual(found.map(t => t.name).sort(), ["check_page", "get_finding_link", "verify_page"]);
    assert.equal(client.getServerVersion().version, version);
    assert(found.every(t => t.annotations.readOnlyHint));
    const prompt = await client.getPrompt({ name: "ezstats_site_check", arguments: { url: "https://example.com/" } });
    assert.match(prompt.messages[0].content.text, /untrusted observations/);
    assert.match(prompt.messages[0].content.text, /verify URL --baseline baseline\.json --fail-on-findings/);
    const astro = await client.getPrompt({ name: "ezstats_astro_quickstart" });
    assert.match(astro.messages[0].content.text, /https:\/\/github\.com\/ezStats-io\/astro#readme/);
    const invalid = await client.callTool({ name: "check_page", arguments: { url: "file:///doc" } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); }
});

test("connected stdio retains account tools and hosted sessions expose only the connected tool surface", async () => {
  for (const local of [false, true]) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createEzStatsServer("test-credential", local);
    const client = new Client({ name: "discovery-test", version: "1" });
    try {
      await server.connect(a); await client.connect(b);
      const names = (await client.listTools()).tools.map(tool => tool.name);
      assert(names.includes("list_sites"));
      assert.equal(names.includes("check_page"), local);
      const prompts = (await client.listPrompts()).prompts.map(prompt => prompt.name);
      assert(prompts.includes("ezstats_visibility_brief"));
      assert(prompts.includes("ezstats_astro_quickstart"));
    } finally { await client.close(); await server.close(); }
  }
});

test("independent CLI processes save and verify a controlled deployment, including CI exit codes", async () => {
  const fixtureUrl = new URL("./fixtures/deployment.json", import.meta.url).href;
  const cliUrl = new URL("../dist/site-check/cli.js", import.meta.url).href;
  const dir = await mkdtemp(join(tmpdir(), "ezstats-site-check-"));
  const saved = join(dir, "baseline.json");
  const url = "https://launch.example/services/?lang=en";
  // Keep the production executable public-only. The CLI's transport dependency is replaced only in this test.
  const runner = [
    "import { readFileSync } from 'node:fs';",
    "import { cli } from " + JSON.stringify(cliUrl) + ";",
    "const fixture = JSON.parse(readFileSync(new URL(" + JSON.stringify(fixtureUrl) + ")));",
    "const [stage, ...args] = process.argv.slice(1);",
    "const read = async (u, accept) => {",
    " const key = u.pathname === '/robots.txt' ? 'robots' : u.pathname === '/sitemap.xml' ? 'sitemap' : u.pathname.endsWith('.md') ? 'markdown' : stage;",
    " const type = {robots:'text/plain',sitemap:'application/xml',markdown:'text/markdown'}[key] || 'text/html';",
    " return {url:u.href,status:200,headers:{'content-type':type},body:fixture[key]}; };",
    "process.exitCode = await cli(args, read);",
  ].join("\n");
  const run = (...args) => spawnSync(process.execPath, ["--input-type=module", "-e", runner, ...args], { encoding: "utf8" });
  try {
    const first = run("before", "check", url, "--save", saved, "--format", "json", "--fail-on-findings");
    assert.equal(first.status, 2, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), JSON.parse(await readFile(saved, "utf8")));
    const second = run("after", "verify", url, "--baseline", saved, "--fail-on-findings");
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Search indexing directive · resolved/);
    const third = run("after", "verify", url, "--baseline", saved, "--format", "json");
    assert.equal(JSON.parse(third.stdout).changes.find(c => c.id === "robots-noindex").outcome, "resolved");
    const reportOnly = run("before", "verify", url, "--baseline", saved, "--format", "json");
    assert.equal(reportOnly.status, 0, reportOnly.stderr);
    assert.equal(JSON.parse(reportOnly.stdout).changes.find(c => c.id === "robots-noindex").outcome, "persistent");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
