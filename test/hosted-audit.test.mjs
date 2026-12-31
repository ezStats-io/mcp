import { test } from "node:test";
import assert from "node:assert/strict";
import { EzStatsApiClient } from "../dist/client.js";

test("hosted MCP logs can be joined to API logs without retaining customer values", async ({ mock }) => {
  mock.method(globalThis, "fetch", async () => new Response('{"success":true}', {
    status: 200,
    headers: { "x-request-id": "ddef149e-614f-476a-b865-75c9b3c9aad6" },
  }));
  const logger = mock.method(console, "info", () => {});
  const hosted = new EzStatsApiClient("https://api.example/api/v1", "private-key", true);

  await hosted.request("/heatmaps/%2Fprivate-page?site_id=private-value");
  assert.deepEqual(JSON.parse(logger.mock.calls[0].arguments[0]), {
    event: "hosted_mcp_api_request",
    method: "GET",
    route: "/heatmaps/{parameter}",
    status: 200,
    request_id: "ddef149e-614f-476a-b865-75c9b3c9aad6",
  });

  const local = new EzStatsApiClient("https://api.example/api/v1", "private-key");
  await local.request("/sites");
  assert.equal(logger.mock.callCount(), 1);
});
