#!/usr/bin/env node
import express from "express";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { loadConfig } from "./config.js";
import { createEzStatsServer } from "./server.js";
import { version } from "./version.js";

const config = loadConfig();
const app = express();
app.use(express.json());

const transports = new Map<string, SSEServerTransport>();
const messagePath = `${config.basePath}/messages`;
const ssePath = `${config.basePath}/sse`;
const appOrigin = config.apiUrl.replace(/\/api\/v1\/?$/, "");
const protectedResourceMetadataUrl = `${appOrigin}/.well-known/oauth-protected-resource/mcp`;

function resolveApiKey(req: express.Request) {
  const authHeader = req.header("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice("Bearer ".length).trim();
  }

  const headerKey = req.header("x-ezstats-api-key");
  if (headerKey) {
    return headerKey.trim();
  }

  if (typeof req.query.api_key === "string") {
    return req.query.api_key.trim();
  }

  return undefined;
}

function setOAuthHeaders(res: express.Response) {
  res.setHeader("X-EzStats-MCP-Version", version);
  res.setHeader("X-OAuth-Resource-Metadata", protectedResourceMetadataUrl);
  res.setHeader(
    "WWW-Authenticate",
    `Bearer realm="ezstats", resource_metadata="${protectedResourceMetadataUrl}"`,
  );
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "ezstats-mcp",
    version,
    provisioning_enabled: config.allowProvisioning,
    sse_path: ssePath,
  });
});

app.head(ssePath, (_req, res) => {
  setOAuthHeaders(res);
  res.status(200).end();
});

app.get(ssePath, async (req, res) => {
  res.setHeader("X-EzStats-MCP-Version", version);
  const apiKey = resolveApiKey(req);
  if (!apiKey && !config.allowProvisioning) {
    setOAuthHeaders(res);
    res.status(401).json({ error: "Authorization: Bearer <api_key> is required for hosted MCP." });
    return;
  }

  const server = createEzStatsServer(apiKey);
  const transport = new SSEServerTransport(messagePath, res);
  transports.set(transport.sessionId, transport);
  res.on("close", () => transports.delete(transport.sessionId));
  await server.connect(transport);
});

app.post(messagePath, async (req, res) => {
  const sessionId = req.query.sessionId;
  if (typeof sessionId !== "string") {
    res.status(400).json({ error: "sessionId query parameter is required" });
    return;
  }

  const transport = transports.get(sessionId);
  if (!transport) {
    res.status(404).json({ error: "unknown MCP session" });
    return;
  }

  await transport.handlePostMessage(req, res, req.body);
});

app.listen(config.port, config.host, () => {
  console.log(`[ezstats-mcp] hosted server listening on http://${config.host}:${config.port}${ssePath}`);
});
