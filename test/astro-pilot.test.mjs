import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createEzStatsServer } from "../dist/server.js";

const pilotTools = [
  "plan_astro_free_setup", "apply_astro_free_setup", "get_astro_diagnostic_receipt", "get_astro_migration_baseline",
  "get_site_brief", "refresh_growth_opportunities", "decide_growth_opportunity", "report_growth_release", "attach_growth_release_diagnostic",
  "get_agency_portfolio_exceptions", "get_agency_portfolio_budget",
];
const siteId = "47edfe03-6330-4e8e-b9a2-2e0cb7ec1474";
const runId = "870fb722-c18f-44a2-bf2c-90573bb24e5d";

async function connect(t, key) {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const server = createEzStatsServer(key, true);
  const client = new Client({ name: "astro-pilot-test", version: "1" });
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test("the Astro and agency portfolio MCP tools require an authenticated connector", async t => {
  const anonymous = await connect(t);
  assert(!(await anonymous.listTools()).tools.some(tool => pilotTools.includes(tool.name)));
  const enabled = await connect(t, "test-credential");
  const enabledNames = (await enabled.listTools()).tools.map(tool => tool.name);
  assert(pilotTools.every(name => enabledNames.includes(name)));

  const apiRequests = t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, status: "ready" }));
  const site = { site_url: "https://astro.example/docs", site_id: siteId, intent: "migrate" };
  const plan = await enabled.callTool({ name: "plan_astro_free_setup", arguments: site });
  assert.deepEqual(plan.structuredContent, { success: true, status: "ready" });
  const [planUrl, planOptions] = apiRequests.mock.calls[0].arguments;
  assert.equal(new URL(planUrl).pathname, "/api/v1/astro/setup");
  assert.deepEqual(Object.fromEntries(new URL(planUrl).searchParams), site);
  assert.equal(planOptions.method, "GET");
  assert.equal(planOptions.headers.Authorization, "Bearer test-credential");

  const revision = "a".repeat(64);
  const idempotencyKey = "local-test-astro-apply-01";
  await enabled.callTool({
    name: "apply_astro_free_setup",
    arguments: { ...site, plan_revision: revision, idempotency_key: idempotencyKey },
  });
  const [applyUrl, applyOptions] = apiRequests.mock.calls[1].arguments;
  assert.equal(new URL(applyUrl).pathname, "/api/v1/astro/setup");
  assert.equal(applyOptions.method, "POST");
  assert.equal(applyOptions.headers["Idempotency-Key"], idempotencyKey);
  assert.deepEqual(JSON.parse(applyOptions.body), {
    ...site,
    plan_revision: revision,
    max_monthly_minor: 0,
    max_once_minor: 0,
  });

  await enabled.callTool({ name: "get_astro_diagnostic_receipt", arguments: { site_id: siteId, run_id: runId } });
  assert.equal(new URL(apiRequests.mock.calls[2].arguments[0]).pathname, `/api/v1/sites/${siteId}/astro-diagnostics/${runId}`);
  await enabled.callTool({ name: "get_astro_migration_baseline", arguments: { site_id: siteId, baseline_id: runId } });
  assert.equal(new URL(apiRequests.mock.calls[3].arguments[0]).pathname, `/api/v1/sites/${siteId}/astro-migrations/baselines/${runId}`);
  await enabled.callTool({ name: "get_site_brief", arguments: { site_id: siteId } });
  assert.equal(new URL(apiRequests.mock.calls[4].arguments[0]).pathname, `/api/v1/sites/${siteId}/growth-brief`);
  await enabled.callTool({ name: "refresh_growth_opportunities", arguments: { site_id: siteId } });
  assert.equal(new URL(apiRequests.mock.calls[5].arguments[0]).pathname, `/api/v1/sites/${siteId}/growth-opportunities/refresh`);
  const decision = { revision: 2, decision: "approve", patch_ref: "pull/42" };
  await enabled.callTool({
    name: "decide_growth_opportunity",
    arguments: { site_id: siteId, opportunity_id: runId, ...decision },
  });
  const [decisionUrl, decisionOptions] = apiRequests.mock.calls[6].arguments;
  assert.equal(new URL(decisionUrl).pathname, `/api/v1/sites/${siteId}/growth-opportunities/${runId}/decision`);
  assert.deepEqual(JSON.parse(decisionOptions.body), decision);

  const release = {
    site_url: site.site_url, revision: "build-2026-12-30", environment: "production",
    deployed_at: "2026-12-30T12:00:00Z", diagnostic_run_id: runId,
  };
  await enabled.callTool({
    name: "report_growth_release",
    arguments: { site_id: siteId, idempotency_key: "local-build-2026-12-30", ...release },
  });
  const [releaseUrl, releaseOptions] = apiRequests.mock.calls[7].arguments;
  assert.equal(new URL(releaseUrl).pathname, `/api/v1/sites/${siteId}/releases`);
  assert.equal(releaseOptions.headers["Idempotency-Key"], "local-build-2026-12-30");
  assert.deepEqual(JSON.parse(releaseOptions.body), release);
  await enabled.callTool({
    name: "attach_growth_release_diagnostic",
    arguments: { site_id: siteId, release_id: runId, diagnostic_run_id: runId },
  });
  const [attachmentUrl, attachmentOptions] = apiRequests.mock.calls[8].arguments;
  assert.equal(new URL(attachmentUrl).pathname, `/api/v1/sites/${siteId}/releases/${runId}/diagnostic`);
  assert.deepEqual(JSON.parse(attachmentOptions.body), { diagnostic_run_id: runId });
  await enabled.callTool({
    name: "get_agency_portfolio_exceptions",
    arguments: { agency_id: siteId, page: 2, per_page: 25 },
  });
  const [portfolioUrl] = apiRequests.mock.calls[9].arguments;
  assert.equal(new URL(portfolioUrl).pathname, `/api/v1/agencies/${siteId}/portfolio/exceptions`);
  assert.equal(new URL(portfolioUrl).searchParams.get("page"), "2");
  await enabled.callTool({ name: "get_agency_portfolio_budget", arguments: { agency_id: siteId } });
  assert.equal(new URL(apiRequests.mock.calls[10].arguments[0]).pathname, `/api/v1/agencies/${siteId}/portfolio-budget`);
});
