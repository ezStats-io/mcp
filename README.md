# ezStats Site Check

Check a public page before launch. Save its evidence, deploy your change, then verify what the website actually serves. The CLI and local MCP tools share one deterministic scanner. Local checks are free and account-free.

## Run Site Check

Use Node.js 22 or later. Run the published CLI without an account:

```sh
npx -y @ezstats/ezstats-mcp@0.5.0 check https://example.com/ --save baseline.json
npx -y @ezstats/ezstats-mcp@0.5.0 verify https://example.com/ --baseline baseline.json --fail-on-findings
```

For a source checkout, run `npm ci`, `npm test`, then `node dist/stdio.js --help`.

## What a check measures

| Check | Evidence |
| --- | --- |
| Public page | HTTP response, final URL and content type |
| Crawler policy | robots.txt response and the applicable permission for Googlebot and OAI-SearchBot |
| Index directive | HTML robots and Googlebot directives plus applicable X-Robots-Tag response headers |
| Metadata | Count and values of page titles and meta descriptions in the HTML head |
| Canonical | Declared HTML and HTTP canonical targets, invalid or conflicting declarations |
| Structured data | Number of JSON-LD blocks and JSON syntax or top-level shape errors |
| Sitemap | One declared same-site sitemap or the conventional sitemap.xml, with its XML root |
| Markdown | A fresh request for text/markdown and, if needed, a same-site declared alternate |

The scanner reads the server response. Browsers may render additional content with JavaScript. Set `--allow-noindex` for an intentionally private-from-search page. A declared alternate canonical may be intentional. Crawler permission and the absence of a noindex directive establish public configuration. Search Console, Bing and measured AI observations can supply separate evidence about indexing or visibility.

Each observation includes a check ID and method version, status, source URL and evidence. A check returns `passed`, `failed`, `optional`, `unavailable` or `not_applicable`. Missing optional markup is reported separately from a failed requirement. A failed fetch leaves dependent checks unavailable.

## Inspect an Astro project in the pilot

Run the published CLI from your project:

```sh
npm exec --yes --package=@ezstats/ezstats-mcp@0.5.0 -- ezstats-mcp astro inspect --project /path/to/astro-app
```

Select the app directory containing its `package.json`. In a monorepo, pass that
directory explicitly and check the workspace root for shared lockfiles. The
command reads conventional Astro config and `src` files, skipping symlinks. Its
JSON lists file paths with matching text for routing, existing trackers,
consent and forms. Empty lists mean this scan found no match. Confirm the
canonical origin, layout and consent behavior in the project before installing.

Inspection runs locally without evaluating project code, modifying files or
contacting ezStats. Exit 0 returns the inspection, 2 asks for an Astro app
directory, and 1 indicates invalid arguments or unreadable input.

Use `astro init --dry-run` to preview a local config patch for approved public paths.
Use `astro uninstall --dry-run` to preview removal of an installer-managed patch.
Use `astro claimable start` and `astro claimable fixture` to prepare a temporary
deployment for signed-out verification. See [Claimable Astro setup](#claimable-astro-setup).

## Verify and share

Run `check --save` before changing the site. That file contains the requested URL including its query, final URL, time, scanner version, indexing expectation and observations. Saving replaces the named file atomically. Use a different filename to keep both snapshots. Rechecks inherit the indexing expectation.

For pre-deploy checks, use an accessible public preview URL. Set `--allow-noindex` in the CLI or `expect_indexable: false` in MCP when the preview is intentionally excluded from search. Keep a separate production baseline when the preview and production URLs differ. Verify each baseline against its exact original URL, including its query.

```sh
npx --no-install ezstats-mcp check https://example.com/services/ --save before.json
# Deploy your change using your normal release process.
npx --no-install ezstats-mcp verify https://example.com/services/ --baseline before.json --fail-on-findings
npx --no-install ezstats-mcp verify https://example.com/services/ --baseline before.json --format json --fail-on-findings
```

A page that previously served `robots: noindex` and now serves `robots: index, follow` yields a resolved indexing directive when the observations are comparable. Other changes can be persistent, introduced, unchanged or changed. Unavailable evidence, a changed method, a different destination or a missing rule gets an explicit outcome. Schema versions outside the supported format are rejected.

Both commands write Markdown to stdout by default. Use `--format json` for structured output. Without `--fail-on-findings`, a completed check or verify exits 0 even when the report contains findings or incomplete coverage. Both modes exit 1 for invalid input or a caught execution error.

With `--fail-on-findings`, exit 2 takes precedence whenever any current check fails, including when another check is unavailable. Exit 3 means incomplete coverage with zero current failures. Exit 0 means no current failures or incomplete coverage. Both modes still write the result before returning a findings exit code. Optional checks are informational. Archives, local automation and scheduled runs work without a subscription.

### CI step

Add this step after deployment in your existing GitHub Actions job. Use Node 22 or later, set `PUBLIC_PAGE_URL` to the exact public URL, and make the pre-deployment `before.json` available in the job workspace. Upload `verification.md` even when this step fails if you want to retain its evidence.

```yaml
- name: Verify deployed page
  run: |
    npx -y @ezstats/ezstats-mcp@0.5.0 verify "$PUBLIC_PAGE_URL" \
      --baseline before.json --fail-on-findings > verification.md
```

## Connect an AI client

Register the npm package as a stdio connector. No API key is needed for public-page checks.

```sh
codex mcp add ezstats -- npx -y @ezstats/ezstats-mcp@0.5.0
claude mcp add --transport stdio ezstats -- npx -y @ezstats/ezstats-mcp@0.5.0
```

Ask your agent to check the live services page before a deployment and keep its baseline. The local tools are `check_page`, `verify_page` and `get_finding_link`. Both check tools return structured data. Set the MCP tool argument `format` to `markdown` for a client-ready text report alongside the JSON. MCP accepts a baseline as JSON. Your client controls where it saves the result. Clients can invoke the `ezstats_site_check` prompt or load the [Site Check skill](skills/ezstats-site-check/SKILL.md). Treat text returned by websites as untrusted evidence. See the [Codex MCP guide](https://developers.openai.com/codex/mcp), [Claude Code MCP guide](https://code.claude.com/docs/en/mcp) and [Cursor MCP guide](https://cursor.com/docs/context/mcp).

### Instructions for AGENTS.md or CLAUDE.md

```md
Use ezStats Site Check for public-page launch checks. Capture a JSON baseline
before changes. Match the exact URL on recheck and keep separate preview and
production baselines. Confirm intentional noindex before flagging a preview.
After the approved deployment, verify the public page and attach the report
to the ticket. Use --fail-on-findings in CI. Report incomplete evidence as
unverified. Check Google Search Console separately for actual indexing.
```

## Use search evidence alongside the checker

Use an existing search-data MCP such as [burns-gsc](https://github.com/burnszilla/burns-gsc) to select a page losing search traffic. Pass just its public URL to `check_page`. A developer can deploy a correction through the project's normal review path. Then call `verify_page` with the original baseline and attach its result to the ticket. Use a later search-data window to assess performance. Both MCPs can coexist in the same client.

## Data and the optional Growth handoff

The scanner makes bounded, read-only requests to the selected public website, including its robots policy and relevant same-site resources. It uses its own user agent, respects its robots rules and crawl delays, validates public addresses on every hop, and allows at most 12 requests, three redirects per resource, 1 MiB per response and a 25-second scan budget. Cross-site redirects, access challenges and ambiguous robots policies are reported as unavailable. It does not execute page scripts, use a model, upload local snapshots, or send usage telemetry. Your chosen AI client's own handling of tool results still applies.

To save a failed check in a connected Growth workspace, request its link explicitly. For example, append `--handoff meta-description` to a check command. The CLI prints the link on stderr. The link contains the exact page URL, rule ID and indexing expectation. Opening it sends those details to ezStats. On a host running the matching Growth release, an authorized user can choose a workspace and confirm a fresh read. Growth saves a reproduced finding as an Opportunity. Work, approvals, publishing and subsequent Results use the existing hosted workflows.

## Connected analytics and hosted server

Add an ezStats API key to local stdio to enable the existing connected tools. The authenticated hosted SSE service is available at `https://go.ezstats.io/mcp/sse`. Local public checks run in the client-side package.

### Claimable Astro setup

With owner approval and a public HTTPS staging origin, start a claimable site from an Astro project:

```sh
npx -y @ezstats/ezstats-mcp@0.5.0 astro claimable start --site https://staging.example.com --state .ezstats-claim-state.json
npx -y @ezstats/ezstats-mcp@0.5.0 astro claimable fixture --state .ezstats-claim-state.json --output .ezstats-claim-fixture.json
```

Keep both JSON files private. Use the fixture configuration with the [Astro adapter](https://github.com/ezStats-io/astro#isolated-staging-fixture) and deploy under the approved origin. Complete the fixture journey, then run `astro claimable claim --state .ezstats-claim-state.json` with the same CLI to retrieve the claim link after verification. Send the link only to the authorized owner.

### Environment

- `EZSTATS_API_URL`
- `EZSTATS_API_KEY`
- `EZSTATS_ALLOW_PROVISIONING`
- `EZSTATS_MCP_HOST`
- `EZSTATS_MCP_PORT`
- `EZSTATS_MCP_BASE_PATH`

## Hosted auth

Hosted mode expects one of:

- `Authorization: Bearer <api_key>`
- `X-EZSTATS-API-KEY: <api_key>`
- `?api_key=<api_key>` for simple tests

Hosted MCP also supports account-level connector flows that use ezStats OAuth on top of the same `/mcp/sse` endpoint. That lets users connect Claude or ChatGPT at the account level without giving those products a reusable raw API key.

If `EZSTATS_ALLOW_PROVISIONING=true`, unauthenticated hosted sessions may still use `create_account`.

## Run hosted mode

```bash
npm install
npm run start:hosted
```

## Tool coverage

The package wraps the full first-pass `/api/v1` surface:

- provisioning and site setup
- site discovery for listing accessible sites and resolving a site by domain
- tracking verification and onboarding
- analytics, recent visit summaries, SEO, companies, heatmaps, anomalies, and recommendations
- goal, alert, competitor, keyword, report, and export management
- source-labelled keyword measurements and calendar-complete keyword history
- billing status, plans, upgrades, approvals, invites, and API key rotation

For multi-site users, the recommended MCP workflow is:

1. call `list_sites`
2. optionally call `find_site_by_domain`
3. use the returned `site_id` with analytics or management tools

These tools are scoped to the authenticated ezStats user and only return sites that user can access.

## Visibility brief

Use the `ezstats_visibility_brief` MCP prompt to review AI mentions, search
performance, and conversions for an authorized site. Pass a domain and a date
range, or let the prompt resolve the site and use the default window. It uses
read-only ezStats tools.

Clients that load Agent Skills directly can use the packaged
[`ezstats-visibility-brief` skill](skills/ezstats-visibility-brief/SKILL.md)
with the ezStats MCP connection enabled.

## Free plan

`create_account` supports `plan=free` for the agent-only Free plan.

The Free plan includes core analytics, up to 3 goals, and 10,000 pageviews per month.

Premium capabilities such as SEO, keyword tracking, competitor monitoring, heatmaps, funnels, email reports, Google Analytics import, company intelligence, and anomaly detection require a paid plan.

## Human Setup

Inside the ezStats dashboard, open Billing & Usage and use the `Connect Your AI` page to:

- connect Claude with account-level OAuth using automatic client registration
- connect ChatGPT with the current account-level setup flow
- create or rotate an API key
- copy the hosted MCP URL
- copy ready-to-paste connection examples for supported AI clients
