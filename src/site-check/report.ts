import { readFileSync } from "node:fs";
import { z } from "zod";
import { publicUrl } from "./network.js";

export const rules: Record<string, string> = JSON.parse(readFileSync(new URL("../../site-check-rules.json", import.meta.url), "utf8"));

export type Rule = keyof typeof rules;
export const observation = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), label: z.string().min(1).max(160),
  method: z.number().int().positive(),
  status: z.enum(["passed", "failed", "optional", "unavailable", "not_applicable"]),
  source: z.string().url().max(4096), evidence: z.array(z.string().max(4600)).min(1).max(20),
});
export type Observation = z.infer<typeof observation>;
export const snapshot = z.object({
  schemaVersion: z.literal(1), scannerVersion: z.string().min(1).max(64),
  checkedAt: z.string().datetime({ offset: true }), url: z.string().max(4096).url(),
  finalUrl: z.string().max(4096).url(), expectIndexable: z.boolean(),
  checks: z.array(observation).min(1).max(100),
}).refine(value => new Set(value.checks.map(check => check.id)).size === value.checks.length, "Duplicate check IDs.");
export type Snapshot = z.infer<typeof snapshot>;
export type Status = Observation["status"];

export function observed(id: Rule, status: Status, source: string, ...evidence: string[]): Observation {
  return { id, label: rules[id], method: 1, status, source, evidence: evidence.slice(0, 20).map(text =>
    text.length > 4600 ? text.slice(0, 4575) + " … [excerpt ends]" : text) };
}

export function compatibleTarget(input: string, baseline: Snapshot) {
  if (publicUrl(input).href !== publicUrl(baseline.url).href) throw new Error("Verify the same requested URL, including its query, as the saved baseline.");
}

function outcome(before?: Observation, after?: Observation) {
  if (!before || !after || before.method !== after.method) return "incomparable";
  if (before.status === "unavailable" || after.status === "unavailable") return "unavailable";
  if (before.status === "failed" && after.status === "passed") return "resolved";
  if (before.status === "failed" && after.status === "failed") return "persistent";
  if (before.status === "passed" && after.status === "failed") return "introduced";
  if (before.status !== after.status && (before.status === "not_applicable" || after.status === "not_applicable")) return "incomparable";
  if (before.status === "optional" && after.status === "failed") return "introduced";
  return before.status === after.status && JSON.stringify(before.evidence) === JSON.stringify(after.evidence) ? "unchanged" : "changed";
}

export function compare(before: Snapshot, after: Snapshot) {
  compatibleTarget(after.url, before);
  if (before.expectIndexable !== after.expectIndexable) throw new Error("The saved and current indexing expectations differ.");
  const ids = new Set([...before.checks, ...after.checks].map(check => check.id));
  const changes = [...ids].map(id => {
    const old = before.checks.find(check => check.id === id);
    const fresh = after.checks.find(check => check.id === id);
    const redirected = before.finalUrl !== after.finalUrl && id !== "page-access";
    const differentSource = id !== "page-access" && old && fresh && old.source !== fresh.source;
    return { id, outcome: redirected || differentSource ? "incomparable" : outcome(old, fresh), before: old ?? null, after: fresh ?? null };
  });
  return { schemaVersion: 1 as const, url: after.url, before: { checkedAt: before.checkedAt, scannerVersion: before.scannerVersion, finalUrl: before.finalUrl },
    after: { checkedAt: after.checkedAt, scannerVersion: after.scannerVersion, finalUrl: after.finalUrl }, changes };
}

// Escape Markdown delimiters and raw HTML. URLs and directives remain readable in the source file.
function escape(text: string) {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\x60\\*_{}\[\]#!|~]/g, ch => "\\" + ch);
}

const note = "Public observations describe what the site served at check time. Search indexing, AI citations and traffic require separate evidence.";
function evidence(check: Observation) { return check.evidence.map(line => "  - " + escape(line)).join("\n"); }

// In display order. Guidance comes from the rule, never from observed website text.
const nextSteps = {
  "page-access": "Restore the expected public page and check the URL again.",
  "robots-noindex": "If this page should be indexed, remove the applicable noindex directive and recheck the same URL.",
  "googlebot-access": "Review the robots.txt rule for Googlebot if the page should be discoverable in Google Search.",
  "canonical": "Correct invalid or conflicting canonical declarations so they agree on the intended URL.",
  "title": "Keep exactly one non-empty page title in the HTML head.",
  "meta-description": "Add or keep one non-empty meta description that accurately summarizes the page.",
  "ai-search-access": "Review the robots.txt rule for OAI-SearchBot if access for AI search is desired.",
  "structured-data": "Correct the malformed JSON-LD and recheck the public page.",
  "markdown": "Repair the advertised Markdown alternate so it returns readable Markdown.",
};

type Report = Snapshot | ReturnType<typeof compare>;

function reportSummary(report: Report): string[] {
  const lines = ["## Executive summary", ""];
  const verification = "changes" in report;
  const current = verification ? report.changes.flatMap(row => row.after ?? []) : report.checks;
  const failures = current.filter(check => check.status === "failed");
  const counts: string[] = [];
  const details: string[] = [];
  const list = (heading: string, checks: readonly Observation[]) => {
    if (checks.length) details.push("- **" + heading + "** · " + checks.map(check => escape(check.label)).join(", "));
  };
  let incomplete: number;

  if (verification) {
    const resolved = report.changes.filter(row => row.outcome === "resolved");
    const introduced = report.changes.filter(row => row.outcome === "introduced");
    const persistent = report.changes.filter(row => row.outcome === "persistent");
    const unverified = report.changes.filter(row => row.outcome === "unavailable" || row.outcome === "incomparable");
    incomplete = unverified.length;
    if (resolved.length || !incomplete) counts.push(resolved.length + " resolved");
    if (introduced.length || !incomplete) counts.push(introduced.length + " new " + (introduced.length === 1 ? "issue" : "issues"));
    if (persistent.length || !incomplete) counts.push(persistent.length + " still open");
    const other = failures.length - introduced.length - persistent.length;
    if (other) counts.push(other + " other current " + (other === 1 ? "finding" : "findings"));
    list("Resolved", resolved.map(row => row.after!));
    list("New issues", introduced.map(row => row.after!));
    list("Still open", persistent.map(row => row.after!));
    const lastKnown = unverified.flatMap(row => row.before?.status === "failed" ? [row.before] : []);
    list("Last known findings awaiting recheck", lastKnown);
    list(lastKnown.length ? "Other checks awaiting recheck" : "Checks awaiting recheck",
      unverified.filter(row => row.before?.status !== "failed").map(row => (row.after ?? row.before)!));
  } else {
    const unverified = current.filter(check => check.status === "unavailable");
    incomplete = unverified.length;
    list("Checks awaiting recheck", unverified);
    const passed = current.filter(check => check.status === "passed").length;
    const optional = current.filter(check => check.status === "optional").length;
    const excluded = current.filter(check => check.status === "not_applicable").length;
    counts.push(passed + " passed", failures.length + " " + (failures.length === 1 ? "finding" : "findings"));
    if (optional) counts.push(optional + " optional");
    if (excluded) counts.push(excluded + " not applicable");
  }
  if (incomplete) {
    lines.push("**Coverage is incomplete.**", "");
    counts.push(incomplete + " couldn't be verified");
  }
  lines.push("**" + counts.join(" · ") + "**", "");
  if (details.length) lines.push(...details, "");

  lines.push("## Recommended next steps", "");
  if (incomplete) lines.push("- Review the checks with incomplete coverage and retry the same URL. Capture a fresh baseline if the comparison target or method has changed.");
  const actions = Object.entries(nextSteps).filter(([id]) => failures.some(check => check.id === id)).slice(0, 3);
  for (const [, action] of actions) lines.push("- " + action);
  if (failures.length > actions.length) lines.push("- Review the detailed evidence for the remaining findings.");
  if (failures.length) lines.push("- Run another check after the corrections are deployed.");
  if (!failures.length && !incomplete) {
    lines.push(verification
      ? "- Keep the verification report with this deployment. Recheck the same URL after future changes."
      : "- Save the JSON baseline and verify the same URL after deployment.");
  }
  lines.push("", "---", "", "**Detailed evidence**", "");
  return lines;
}

export function markdown(report: Report): string {
  const lines = ["# ezStats " + ("changes" in report ? "Site Verify" : "Site Check"), "", escape(report.url), ""];
  lines.push(...reportSummary(report));
  if ("changes" in report) {
    for (const [name, ref] of [["Before", report.before], ["After", report.after]] as const) {
      lines.push(name + " · " + escape(ref.checkedAt) + " · scanner " + escape(ref.scannerVersion) + " · " + escape(ref.finalUrl), "");
    }
    for (const change of report.changes.filter(change => change.outcome !== "unchanged")) {
      lines.push("## " + escape((change.after ?? change.before)!.label) + " · " + change.outcome, "");
      for (const [name, check] of [["Before", change.before], ["After", change.after]] as const) {
        lines.push("- " + name + (check ? " · " + check.status + " · " + escape(check.source) + " · method " + check.method : " · check absent"));
        if (check) lines.push(evidence(check));
      }
      lines.push("");
    }
    const stable = report.changes.filter(change => change.outcome === "unchanged");
    if (stable.length) {
      lines.push("## Unchanged checks", "");
      for (const change of stable) {
        const check = change.after!;
        lines.push("- **" + escape(check.label) + "** · " + check.status + " · " + escape(check.source) + " · method " + check.method,
          evidence(check));
      }
      lines.push("");
    }
  } else {
    lines.push(escape(report.checkedAt) + " · scanner " + escape(report.scannerVersion), "", "Final URL · " + escape(report.finalUrl), "");
    const failed = report.checks.filter(check => check.status === "failed");
    for (const check of [...failed, ...report.checks.filter(check => check.status !== "failed")]) {
      lines.push("## " + escape(check.label) + " · " + check.status, "", "- Check · " + escape(check.id) + " · method " + check.method,
        "- Source · " + escape(check.source), evidence(check), "");
    }
  }
  return [...lines, note, ""].join("\n");
}

export function handoff(report: Snapshot, id: string): string {
  const target = publicUrl(report.url);
  // A finding link goes into browser history and may reach access logs. Preserve
  // the exact variant or decline the handoff. The private baseline stays usable.
  const query = report.url.split("?").slice(1).join("?");
  const pairs = query ? query.split("&") : [];
  if (!/\.[a-z]{2,63}$/i.test(target.hostname) || /\.home\.arpa$/i.test(target.hostname) || report.url.includes("#") ||
      /[%@?#\\\x00-\x1f\x7f]|\/(?:r|reset|password\/reset|invite|magic-link|shared?|token|secret|preview|private|auth|signature|signed|portal|login|wp-admin)(?:[-_/]|$)|[0-9a-f]{24,}|[a-z0-9_-]{40,}/i.test(decodeURIComponent(target.pathname)) ||
      pairs.some(pair => !/^(?:(?:lang|locale|hl)=[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}|page=[1-9][0-9]{0,5})$/i.test(pair)) ||
      new Set(pairs.map(pair => pair.split("=")[0].toLowerCase())).size !== pairs.length) {
    throw new Error("Keep this URL local. Check a public page without private links or sensitive parameters to share a finding.");
  }
  if (!Object.hasOwn(rules, id) || !report.checks.some(check => check.id === id && check.status === "failed")) throw new Error("Choose a failed check ID from this report.");
  const link = new URL("https://go.ezstats.io/growth/site-check");
  link.searchParams.set("url", report.url);
  link.searchParams.set("rule", id);
  link.searchParams.set("expect_index", report.expectIndexable ? "1" : "0");
  return link.href;
}
