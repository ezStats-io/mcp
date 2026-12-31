export type EzStatsConfig = {
  apiUrl: string;
  apiKey?: string;
  allowProvisioning: boolean;
  host: string;
  port: number;
  basePath: string;
};

export function loadConfig(): EzStatsConfig {
  return {
    apiUrl: process.env.EZSTATS_API_URL ?? "https://go.ezstats.io/api/v1",
    apiKey: process.env.EZSTATS_API_KEY,
    allowProvisioning: process.env.EZSTATS_ALLOW_PROVISIONING === "true",
    host: process.env.EZSTATS_MCP_HOST ?? "127.0.0.1",
    port: Number(process.env.EZSTATS_MCP_PORT ?? "8787"),
    basePath: (process.env.EZSTATS_MCP_BASE_PATH ?? "/mcp").replace(/\/+$/, ""),
  };
}
