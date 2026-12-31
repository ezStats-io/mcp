import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EzStatsApiClient, type RequestOptions } from "./client.js";

type RegisterToolOptions = {
  allowProvisioning?: boolean;
  authenticated?: boolean;
};

function queryString(params: Record<string, string | number | boolean | undefined>) {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }

    query.set(key, String(value));
  }

  const rendered = query.toString();
  return rendered ? `?${rendered}` : "";
}

function toStructuredContent(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }

  return { result: payload };
}

function toContentText(payload: unknown): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const objectPayload = payload as Record<string, unknown>;
    const summary = objectPayload.summary;
    const displayPayload = Object.fromEntries(
      Object.entries(objectPayload).filter(([key]) => key !== "summary"),
    );
    const hasDetailFields = Object.keys(displayPayload).length > 0;

    if (typeof summary === "string" && summary.trim() !== "") {
      if (hasDetailFields) {
        return `${summary}\n\n${JSON.stringify(displayPayload, null, 2)}`;
      }

      return summary;
    }
  }

  return JSON.stringify(payload, null, 2);
}

async function requestTool(client: EzStatsApiClient, path: string, options?: RequestOptions) {
  const payload = await client.request(path, options);

  return {
    content: [
      {
        type: "text" as const,
        text: toContentText(payload),
      },
    ],
    structuredContent: toStructuredContent(payload),
  };
}

export function registerTools(
  server: McpServer,
  client: EzStatsApiClient,
  options: RegisterToolOptions = {},
) {
  const allowProvisioning = options.allowProvisioning ?? false;

  if (options.authenticated) {
    const astroSetupInput = {
      site_url: z.string().url().describe("Exact HTTPS site URL, including any Astro base path"),
      intent: z.enum(["new", "migrate"]),
      site_id: z.string().uuid().optional().describe("Existing site UUID. Required for migration."),
    };

    server.tool(
      "plan_astro_free_setup",
      "Plan setup for an Astro site under the verified owner's active Free account. This does not create a site or change billing.",
      astroSetupInput,
      async (input) => requestTool(client, `/astro/setup${queryString(input)}`),
    );
    server.tool(
      "apply_astro_free_setup",
      "Apply an authorized Astro Free setup plan for zero incremental cost. Reuse the same idempotency key to retry an apply.",
      {
        ...astroSetupInput,
        plan_revision: z.string().regex(/^[a-f0-9]{64}$/),
        idempotency_key: z.string().regex(/^[A-Za-z0-9._:-]{8,160}$/),
      },
      async ({ idempotency_key, ...plan }) => requestTool(client, "/astro/setup", {
        method: "POST",
        idempotencyKey: idempotency_key,
        body: { ...plan, max_monthly_minor: 0, max_once_minor: 0 },
      }),
    );
    server.tool(
      "get_astro_diagnostic_receipt",
      "Read persisted pageview and controlled fixture quote evidence for an authorized Astro diagnostic run.",
      { site_id: z.string().uuid(), run_id: z.string().uuid() },
      async ({ site_id, run_id }) => requestTool(client, `/sites/${site_id}/astro-diagnostics/${run_id}`),
    );
    server.tool(
      "get_astro_migration_baseline",
      "Read a saved WordPress cutover baseline and current site and goal continuity for an authorized Astro migration.",
      { site_id: z.string().uuid(), baseline_id: z.string().uuid() },
      async ({ site_id, baseline_id }) => requestTool(client, `/sites/${site_id}/astro-migrations/baselines/${baseline_id}`),
    );
    server.tool(
      "get_site_brief",
      "Read an owned site's evidence-backed growth brief and follow-up reviews.",
      { site_id: z.string().uuid() },
      async ({ site_id }) => requestTool(client, `/sites/${site_id}/growth-brief`),
    );
    server.tool(
      "refresh_growth_opportunities",
      "Save current evidence-backed opportunities as reviewable revisions for an owned site.",
      { site_id: z.string().uuid() },
      async ({ site_id }) => requestTool(client, `/sites/${site_id}/growth-opportunities/refresh`, { method: "POST" }),
    );
    server.tool(
      "decide_growth_opportunity",
      "Record the owner's approval or dismissal of a saved opportunity revision.",
      {
        site_id: z.string().uuid(),
        opportunity_id: z.string().uuid(),
        revision: z.number().int().positive(),
        decision: z.enum(["approve", "dismiss"]),
        patch_ref: z.string().regex(/^[A-Za-z0-9._/-]{1,160}$/).optional(),
      },
      async ({ site_id, opportunity_id, ...body }) => requestTool(client, `/sites/${site_id}/growth-opportunities/${opportunity_id}/decision`, { method: "POST", body }),
    );
    server.tool(
      "report_growth_release",
      "Record an authenticated deployment reference and any saved diagnostic or migration evidence. Reuse the same idempotency key for retries.",
      {
        site_id: z.string().uuid(),
        site_url: z.string().url(),
        revision: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
        environment: z.enum(["production", "preview"]),
        deployed_at: z.string().datetime({ offset: true }),
        idempotency_key: z.string().regex(/^[A-Za-z0-9._:-]{8,160}$/),
        diagnostic_run_id: z.string().uuid().optional(),
        migration_baseline_id: z.string().uuid().optional(),
        opportunity_id: z.string().uuid().optional(),
        patch_ref: z.string().regex(/^[A-Za-z0-9._/-]{1,160}$/).optional(),
        route_checked_at: z.string().datetime({ offset: true }).optional(),
        routes: z.array(z.object({
          source_path: z.string().max(499),
          observed_status: z.number().int().min(100).max(599),
          observed_redirect_path: z.string().max(499).nullable(),
          final_status: z.number().int().min(100).max(599).nullable(),
          canonical_path: z.string().max(499).nullable(),
          indexable: z.boolean().nullable(),
        })).min(1).max(16).optional(),
      },
      async ({ site_id, idempotency_key, ...body }) => requestTool(client, `/sites/${site_id}/releases`, {
        method: "POST",
        idempotencyKey: idempotency_key,
        body,
      }),
    );
    server.tool(
      "attach_growth_release_diagnostic",
      "Attach a terminal diagnostic run to its previously reported release.",
      { site_id: z.string().uuid(), release_id: z.string().uuid(), diagnostic_run_id: z.string().uuid() },
      async ({ site_id, release_id, diagnostic_run_id }) => requestTool(client, `/sites/${site_id}/releases/${release_id}/diagnostic`, {
        method: "POST",
        body: { diagnostic_run_id },
      }),
    );
    server.tool(
      "get_agency_portfolio_exceptions",
      "Review release, measurement, CRM, and cost exceptions across agency client sites this credential may access.",
      { agency_id: z.string().uuid(), page: z.number().int().min(1).optional(), per_page: z.number().int().min(1).max(50).optional() },
      async ({ agency_id, ...query }) => requestTool(client, `/agencies/${agency_id}/portfolio/exceptions${queryString(query)}`),
    );
    server.tool(
      "get_agency_portfolio_budget",
      "Read the monthly USD cost limit and remaining authorization budget for an agency administrator.",
      { agency_id: z.string().uuid() },
      async ({ agency_id }) => requestTool(client, `/agencies/${agency_id}/portfolio-budget`),
    );
  }

  server.tool(
    "create_account",
    "Create one ezStats account, optionally with its first site. If you already have an account API key, use create_site for additional websites.",
    {
      email: z.string().email().describe("Account owner email"),
      site_url: z.string().url().optional().describe("Optional first site URL"),
      plan: z.string().optional().describe("Optional launch plan slug. Defaults to connect"),
      billing_cycle: z.enum(["monthly", "annual"]).optional().describe("Preferred billing cycle"),
      skip_billing_setup: z.boolean().optional().describe("If true, defer checkout and email the billing contact after the account owner verifies"),
      billing_contact_email: z.string().email().optional().describe("Optional billing owner email if different from the account owner"),
      billing_contact_name: z.string().optional().describe("Optional billing owner display name"),
      billing_contact_role: z.enum(["owner", "billing_admin"]).optional().describe("Optional billing role for the contact who will manage billing"),
    },
    async ({ email, site_url, plan, billing_cycle, skip_billing_setup, billing_contact_email, billing_contact_name, billing_contact_role }) => {
      if (!allowProvisioning) {
        throw new Error("Provisioning is disabled for this MCP server.");
      }

      return requestTool(client, "/accounts", {
        method: "POST",
        body: { email, site_url, plan, billing_cycle, skip_billing_setup, billing_contact_email, billing_contact_name, billing_contact_role },
      });
    },
  );

  server.tool(
    "list_sites",
    "List the sites the authenticated ezStats user can access. Use this when you need to discover available domains or look up a site_id.",
    {
      search: z.string().optional().describe("Optional domain or name filter, such as example.com"),
    },
    async ({ search }) => requestTool(client, `/sites${queryString({ search })}`),
  );

  server.tool(
    "find_site_by_domain",
    "Find a site by domain name and return its site_id and metadata.",
    {
      domain: z.string().describe("A domain like example.com"),
    },
    async ({ domain }) => requestTool(client, `/sites${queryString({ domain })}`),
  );

  server.tool(
    "create_site",
    "Create a site under the authenticated ezStats account and return a ready-to-install tracking snippet.",
    {
      domain: z.string().describe("The domain of the website you want to track"),
      name: z.string().optional().describe("Optional display name"),
      timezone: z.string().optional().describe("Optional IANA timezone"),
    },
    async ({ domain, name, timezone }) => requestTool(client, "/sites", { method: "POST", body: { domain, name, timezone } }),
  );

  server.tool(
    "get_tracking_snippet",
    "Return the ezStats tracking code for a site in a platform-specific format.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      format: z.enum(["html", "wordpress", "react", "nextjs", "shopify", "webflow"]).optional(),
    },
    async ({ site_id, format }) => requestTool(client, `/sites/${site_id}/snippet${queryString({ format })}`),
  );

  server.tool(
    "verify_tracking",
    "Check whether ezStats is receiving live tracking data for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/sites/${site_id}/verify`),
  );

  server.tool(
    "get_onboarding_status",
    "Return the remaining setup steps for a site, including tracking, Search Console, goals, alerts, and billing.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/sites/${site_id}/onboarding`),
  );

  server.tool(
    "connect_search_console",
    "Start the human-gated Google Search Console connection flow for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/sites/${site_id}/gsc/connect`, { method: "POST" }),
  );

  server.tool(
    "get_search_console_status",
    "Check whether Google Search Console is connected for a site, including refresh timing and latest imported data when available.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/sites/${site_id}/gsc/status`),
  );

  server.tool(
    "rotate_api_key",
    "Rotate the current ezStats API key and keep the old key valid for 24 hours.",
    {},
    async () => requestTool(client, "/api-keys/rotate", { method: "POST" }),
  );

  server.tool(
    "get_site_overview",
    "Get a summary of website traffic for a date range, excluding bot-flagged traffic and suspected spam referrers by default.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional().describe("today, 7d, 30d, 90d, 12m, or YYYY-MM-DD,YYYY-MM-DD"),
      compare: z.boolean().optional().describe("Compare against the prior period"),
      complete_windows: z.boolean().optional().describe("Request retained, complete site-local native analytics periods. Omit period and compare. Requires Growth Kit reads."),
    },
    async ({ site_id, period, compare, complete_windows }) => requestTool(client, `/stats${queryString({ site_id, period, compare, complete_windows })}`),
  );

  server.tool(
    "get_top_pages",
    "Get the top-performing pages for a site, excluding bot-flagged traffic and suspected spam referrers by default.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      sort_by: z.enum(["pageviews", "visitors"]).optional(),
    },
    async ({ site_id, period, limit, sort_by }) => requestTool(client, `/pages${queryString({ site_id, period, limit, sort_by })}`),
  );

  server.tool(
    "get_traffic_sources",
    "Get the leading traffic sources and channel mix for a site, excluding bot-flagged traffic and suspected spam referrers by default.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
      group_by: z.enum(["channel", "source"]).optional(),
    },
    async ({ site_id, period, group_by }) => requestTool(client, `/sources${queryString({ site_id, period, group_by })}`),
  );

  server.tool(
    "get_realtime_visitors",
    "Get the current realtime visitor count, active pages, and leading live traffic sources.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/realtime${queryString({ site_id })}`),
  );

  server.tool(
    "get_recent_visits",
    "Get recent visitor session summaries for a site, excluding bots, suspected data-center automation, and spam referrers by default. Set include_bots=true to review classification names, quality, and reasons.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional().describe("Defaults to 24h. Supports 24h, 7d, 30d, 90d, 12m, or YYYY-MM-DD,YYYY-MM-DD"),
      limit: z.number().int().min(1).max(100).optional(),
      include_bots: z.boolean().optional().describe("Include bot and suspected-automation sessions with classification details when true"),
    },
    async ({ site_id, period, limit, include_bots }) => requestTool(client, `/visits${queryString({ site_id, period, limit, include_bots })}`),
  );

  server.tool(
    "get_goals",
    "Return conversion performance for currently active goals only, plus an overview of archived goals whose conversions are excluded from reporting.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
    },
    async ({ site_id, period }) => requestTool(client, `/goals${queryString({ site_id, period })}`),
  );

  server.tool(
    "get_seo_overview",
    "Return Search Console clicks, impressions, CTR, and top queries for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
    },
    async ({ site_id, period }) => requestTool(client, `/seo/overview${queryString({ site_id, period })}`),
  );

  server.tool(
    "get_keywords",
    "Return source-labelled tracked keyword measurements. Missing rankings are null, never fabricated zeroes.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      source: z.enum(["serp_check", "gsc"]).optional().describe("Measurement source; defaults to serp_check"),
      target_page: z.string().optional().describe("Optional target page filter"),
      page: z.string().optional().describe("Deprecated alias for target_page"),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async ({ site_id, source, target_page, page, limit, offset }) => requestTool(client, `/sites/${site_id}/keywords${queryString({ source, target_page: target_page ?? page, limit, offset })}`),
  );

  server.tool(
    "get_keyword_history",
    "Return a calendar-complete daily history for one configured keyword from an explicit measurement source.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      keyword: z.string().describe("Exact configured keyword phrase"),
      source: z.enum(["serp_check", "gsc"]).describe("SERP rank checks and GSC average position are kept separate"),
      days: z.number().int().min(1).max(365).optional(),
    },
    async ({ site_id, keyword, source, days }) => requestTool(client, `/sites/${site_id}/keywords/history${queryString({ keyword, source, days })}`),
  );

  server.tool(
    "get_competitors",
    "Return competitor analysis and the currently configured competitors for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      competitor: z.string().optional().describe("Optional domain filter"),
    },
    async ({ site_id, competitor }) => requestTool(client, `/seo/competitors${queryString({ site_id, competitor })}`),
  );

  server.tool(
    "get_seo_backlinks",
    "Return backlink monitoring summary and top referring domains for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/seo/backlinks${queryString({ site_id })}`),
  );

  server.tool(
    "get_content_gaps",
    "Return SEO content gap opportunities discovered from competitor and keyword data.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ site_id, limit }) => requestTool(client, `/seo/content-gaps${queryString({ site_id, limit })}`),
  );

  server.tool(
    "get_search_visibility",
    "Return search visibility snapshots including ranked keywords, estimated traffic, and domain rank.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/seo/visibility${queryString({ site_id })}`),
  );

  server.tool(
    "get_battle_reports",
    "Return side-by-side SEO battle reports against tracked competitors.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      competitor: z.string().optional().describe("Optional competitor domain filter"),
    },
    async ({ site_id, competitor }) => requestTool(client, `/seo/battle-reports${queryString({ site_id, competitor })}`),
  );

  server.tool(
    "get_ai_visibility",
    "Return AI visibility prompt performance, mention counts, and mention rate for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ site_id, limit }) => requestTool(client, `/seo/ai-visibility${queryString({ site_id, limit })}`),
  );

  server.tool(
    "get_company_visitors",
    "Return known companies and organizations visiting a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ site_id, period, limit }) => requestTool(client, `/companies${queryString({ site_id, period, limit })}`),
  );

  server.tool(
    "get_heatmap_summary",
    "Return a summary of clicks and scroll behavior for a specific page.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      page: z.string().describe("The tracked page path, such as /pricing"),
    },
    async ({ site_id, page }) => requestTool(client, `/heatmaps/${encodeURIComponent(page)}${queryString({ site_id })}`),
  );

  server.tool(
    "get_anomalies",
    "Return unusual traffic shifts or sudden changes that deserve attention.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
    },
    async ({ site_id, period }) => requestTool(client, `/anomalies${queryString({ site_id, period })}`),
  );

  server.tool(
    "get_recommendations",
    "Return recommendations and next actions for improving site performance.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
    },
    async ({ site_id, period }) => requestTool(client, `/recommendations${queryString({ site_id, period })}`),
  );

  server.tool(
    "list_goal_configs",
    "List active and archived goal configurations for a site, including lifecycle status, archive reason, dates, and whether each goal can be reactivated.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/manage/goals${queryString({ site_id })}`),
  );

  server.tool(
    "create_goal",
    "Create a new conversion goal for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      goal_name: z.string().describe("Human-readable goal name"),
      goal_type: z.string().describe("Goal type, such as page_visit or custom_event"),
      goal_track: z.string().describe("Tracked page path, form selector, or event key"),
      goal_status: z.enum(["active", "archived"]).optional(),
      goal_start_date: z.string().optional().describe("Goal start date in YYYY-MM-DD format; defaults to today"),
      goal_end_date: z.string().optional().describe("Goal end date in YYYY-MM-DD format; active goals require a future date"),
      goal_value: z.number().nonnegative().optional(),
      goal_currency: z.string().optional(),
      is_revenue_goal: z.boolean().optional(),
    },
    async (input) => requestTool(client, "/goals", { method: "POST", body: input }),
  );

  server.tool(
    "update_goal",
    "Update an existing conversion goal.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      goal_id: z.string().describe("The goal UUID"),
      goal_name: z.string().optional(),
      goal_type: z.string().optional(),
      goal_track: z.string().optional(),
      goal_status: z.enum(["active", "archived"]).optional(),
      goal_start_date: z.string().optional().describe("Goal start date in YYYY-MM-DD format"),
      goal_end_date: z.string().optional().describe("Goal end date in YYYY-MM-DD format; provide a future date when reactivating an expired goal"),
      goal_value: z.number().nonnegative().optional(),
      goal_currency: z.string().optional(),
      is_revenue_goal: z.boolean().optional(),
    },
    async ({ goal_id, ...body }) => requestTool(client, `/goals/${goal_id}`, { method: "PUT", body }),
  );

  server.tool(
    "list_alerts",
    "List configured alerts for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
    },
    async ({ site_id }) => requestTool(client, `/alerts${queryString({ site_id })}`),
  );

  server.tool(
    "create_alert",
    "Create a new alert for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      frequency: z.enum(["daily", "weekly", "biweekly", "monthly"]),
      enabled: z.boolean().optional(),
      send_time: z.string().optional(),
      timezone: z.string().optional(),
      email_override: z.string().email().optional(),
    },
    async (input) => requestTool(client, "/alerts", { method: "POST", body: input }),
  );

  server.tool(
    "update_alert",
    "Update an existing site alert.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      alert_id: z.number().int().positive().describe("Internal alert id"),
      frequency: z.enum(["daily", "weekly", "biweekly", "monthly"]).optional(),
      enabled: z.boolean().optional(),
      send_time: z.string().optional(),
      timezone: z.string().optional(),
      email_override: z.string().email().optional(),
    },
    async ({ alert_id, ...body }) => requestTool(client, `/alerts/${alert_id}`, { method: "PUT", body }),
  );

  server.tool(
    "list_competitor_configs",
    "List manually configured competitors for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async ({ site_id, limit, offset }) => requestTool(client, `/sites/${site_id}/competitor-configs${queryString({ limit, offset })}`),
  );

  server.tool(
    "add_competitor",
    "Add a competitor for tracking and analysis.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      url: z.string().url().describe("Competitor homepage URL"),
      name: z.string().optional(),
      notes: z.string().optional(),
    },
    async (input) => requestTool(client, "/competitors", { method: "POST", body: input }),
  );

  server.tool(
    "list_keyword_configs",
    "List manually configured tracked keywords for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async ({ site_id, limit, offset }) => requestTool(client, `/sites/${site_id}/keyword-configs${queryString({ limit, offset })}`),
  );

  server.tool(
    "add_keyword",
    "Add a keyword to track for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      keyword: z.string().describe("Tracked keyword phrase"),
      target_url: z.string().optional(),
      priority: z.number().int().min(1).max(3).optional(),
      location: z.string().optional(),
      language: z.string().optional(),
      device: z.string().optional(),
    },
    async (input) => requestTool(client, "/keywords", { method: "POST", body: input }),
  );

  server.tool(
    "generate_report",
    "Generate a report for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
      format: z.enum(["pdf", "csv", "json"]).optional(),
    },
    async (input) => requestTool(client, "/reports", { method: "POST", body: input }),
  );

  server.tool(
    "export_data",
    "Export analytics data for a site.",
    {
      site_id: z.string().describe("The ezStats site UUID"),
      period: z.string().optional(),
      format: z.enum(["csv", "json"]).optional(),
    },
    async ({ site_id, period, format }) => requestTool(client, `/export${queryString({ site_id, period, format })}`),
  );

  server.tool(
    "get_billing_status",
    "Check billing, trial, plan, and usage status for the authenticated ezStats account.",
    {},
    async () => requestTool(client, "/billing"),
  );

  server.tool(
    "get_usage_status",
    "Check current plan usage and limits for pageviews, sites, goals, keywords, and other tracked capacities.",
    {},
    async () => requestTool(client, "/billing"),
  );

  server.tool(
    "get_plan_options",
    "List available ezStats plans, prices, and limits.",
    {},
    async () => requestTool(client, "/plans"),
  );

  server.tool(
    "start_paid_plan",
    "Start or change a paid plan for the authenticated ezStats account.",
    {
      plan: z.string().describe("Plan slug"),
      billing_cycle: z.enum(["monthly", "annual"]).optional(),
    },
    async ({ plan, billing_cycle }) => requestTool(client, "/billing/upgrade", { method: "POST", body: { plan, billing_cycle } }),
  );

  server.tool(
    "request_billing_approval",
    "Ask a billing owner or stakeholder to approve a plan change.",
    {
      contact_email: z.string().email().describe("Approver email"),
      plan: z.string().describe("Plan slug"),
      billing_cycle: z.enum(["monthly", "annual"]).optional(),
      message: z.string().optional(),
    },
    async (input) => requestTool(client, "/billing/request-approval", { method: "POST", body: input }),
  );

  server.tool(
    "invite_billing_contact",
    "Invite a billing owner or admin to help manage subscription changes.",
    {
      email: z.string().email().describe("Billing contact email"),
      name: z.string().optional(),
      role: z.enum(["billing_admin", "owner"]).optional(),
    },
    async (input) => requestTool(client, "/billing/invite", { method: "POST", body: input }),
  );
}
