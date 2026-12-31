import { loadConfig } from "./config.js";

export type RequestOptions = {
  method?: string;
  body?: unknown;
  apiKey?: string;
  idempotencyKey?: string;
};

export class EzStatsApiClient {
  private readonly apiUrl: string;
  private readonly defaultApiKey?: string;

  constructor(
    apiUrl = loadConfig().apiUrl,
    apiKey = loadConfig().apiKey,
    private readonly auditHostedRequests = false,
  ) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
    this.defaultApiKey = apiKey;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      "Accept": "application/json",
    };

    const token = options.apiKey ?? this.defaultApiKey;
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const response = await fetch(`${this.apiUrl}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    if (this.auditHostedRequests) {
      const method = options.method ?? "GET";
      const pathname = path.split("?")[0];
      // Site, goal, and alert parameters are caller-controlled. Heatmap paths can contain private data.
      const route = pathname.replace(/^\/(sites|goals|alerts|heatmaps)\/.+$/, "/$1/{parameter}");
      console.info(JSON.stringify({
        event: "hosted_mcp_api_request",
        method,
        route,
        status: response.status,
        request_id: response.headers.get("x-request-id"),
      }));
    }

    const rawBody = await response.text();
    let payload: any = {};

    if (rawBody) {
      try {
        payload = JSON.parse(rawBody);
      } catch {
        payload = { message: rawBody };
      }
    }

    if (!response.ok) {
      throw new Error(payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`);
    }

    return payload as T;
  }
}
