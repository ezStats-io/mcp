import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EzStatsApiClient } from "./client.js";
import { loadConfig } from "./config.js";
import { registerTools } from "./tools.js";
import { registerSiteCheck } from "./site-check/tools.js";
import { version } from "./version.js";

const visibilityBrief = readFileSync(
  new URL("../skills/ezstats-visibility-brief/SKILL.md", import.meta.url),
  "utf8",
).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

export function createEzStatsServer(apiKey?: string, local = false) {
  const config = loadConfig();
  const server = new McpServer({
    name: "ezstats",
    version,
  });

  server.registerPrompt(
    "ezstats_astro_quickstart",
    {
      title: "Set up and verify Astro analytics",
      description: "Start a claimable Astro verification with the public CLI, or install standard tracking for an authorized site.",
    },
    () => ({
      messages: [{ role: "user", content: { type: "text", text: [
        "Follow the Astro quickstart at https://github.com/ezStats-io/astro#readme.",
        "For a new site, use the published @ezstats/ezstats-mcp CLI to start a claimable run and @ezstats/astro to create the deployment fixture.",
        "Keep the runner state local and export only the separate fixture state to the test host. The installed CLI and Chromium verifier handle credentials without placing them in this conversation.",
      ].join("\n") } }],
    }),
  );

  if (local) {
    registerSiteCheck(server);
    if (!apiKey && !config.allowProvisioning) return server;
  }
  registerTools(server, new EzStatsApiClient(config.apiUrl, apiKey, !local), {
    allowProvisioning: config.allowProvisioning,
    authenticated: Boolean(apiKey),
  });

  server.registerPrompt(
    "ezstats_visibility_brief",
    {
      title: "ezStats visibility brief",
      description: "Summarize measured AI, search, and conversion visibility for an authorized site.",
      argsSchema: {
        domain: z.string().trim().min(1).optional().describe("Site domain, such as example.com"),
        period: z.string().trim().min(1).optional().describe("Analytics date range, such as 30d"),
      },
    },
    ({ domain, period }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `${visibilityBrief}\n\nRequested inputs\n${JSON.stringify({ domain, period })}`,
        },
      }],
    }),
  );

  return server;
}

export function assertRuntimeConfig(apiKey?: string) {
  const config = loadConfig();

  if (!apiKey && !config.allowProvisioning) {
    throw new Error("EZSTATS_API_KEY is required unless EZSTATS_ALLOW_PROVISIONING=true.");
  }

  return config;
}
