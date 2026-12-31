import { open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { checkPage } from "./scan.js";
import { compatibleTarget, compare, handoff, markdown, snapshot } from "./report.js";
import { version } from "../version.js";
import { readPublic, type ReadResource } from "./network.js";

const usage = [
  "ezStats Site Check " + version,
  "",
  "ezstats-mcp check <url> [--save baseline.json] [--allow-noindex]",
  "ezstats-mcp verify <url> --baseline baseline.json",
  "Both commands: [--format markdown|json] [--fail-on-findings] [--handoff <failed-check-id>]",
  "ezstats-mcp astro inspect [--project <Astro project directory>] (experimental, JSON)",
  "ezstats-mcp astro init [--project <directory>] [--site <HTTPS URL>] --path <public path> [--path <public path>] [--dry-run]",
  "ezstats-mcp astro uninstall [--project <directory>] [--dry-run]",
  "ezstats-mcp astro claimable start --site <HTTPS origin> --state <private file> [--collector <HTTPS origin>]",
  "ezstats-mcp astro claimable fixture --state <private file> --output <private fixture file>",
  "ezstats-mcp astro claimable claim --state <private file> [--collector <HTTPS origin>]",
  "With no arguments, start the local MCP server over stdio.",
  "",
  "Report mode exits 0 after producing a report, including reports with findings.",
  "With --fail-on-findings, current failed checks exit 2 even with incomplete coverage. Incomplete coverage alone exits 3.",
  "Invalid input or an execution error exits 1.",
  "Snapshots are local JSON. --handoff prints a link on stderr and makes no request to ezStats.",
].join("\n");

async function readBaseline(path: string) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Expected a regular JSON baseline under 2 MiB.");
    return snapshot.parse(JSON.parse(await file.readFile("utf8")));
  } finally { await file.close(); }
}

async function saveBaseline(path: string, value: string) {
  const temporary = path + "." + randomUUID() + ".tmp";
  const file = await open(temporary, "wx", 0o600);
  try {
    try { await file.writeFile(value); } finally { await file.close(); }
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function cli(args: string[], read: ReadResource = readPublic): Promise<number> {
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0])) { console.log(usage); return 0; }
  if (args.length === 1 && args[0] === "--version") { console.log(version); return 0; }
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    baseline: { type: "string" }, save: { type: "string" }, format: { type: "string", default: "markdown" },
    "allow-noindex": { type: "boolean" }, "fail-on-findings": { type: "boolean" }, handoff: { type: "string" },
  } });
  const [command, url] = positionals;
  if (positionals.length !== 2 || !["check", "verify"].includes(command) || !["markdown", "json"].includes(values.format!)
      || (command === "verify" ? !values.baseline || values["allow-noindex"] || values.save : !!values.baseline)) throw new Error(usage);
  const before = values.baseline ? await readBaseline(values.baseline) : undefined;
  if (before) compatibleTarget(url, before);
  const current = await checkPage(url, before?.expectIndexable ?? !values["allow-noindex"], read);
  const report = before ? compare(before, current) : current;
  const link = values.handoff ? handoff(current, values.handoff) : undefined;
  if (values.save) await saveBaseline(values.save, JSON.stringify(current, null, 2) + "\n");
  process.stdout.write(values.format === "json" ? JSON.stringify(report, null, 2) + "\n" : markdown(report));
  if (link) console.error(link);
  if (!values["fail-on-findings"]) return 0;
  if (current.checks.some(c => c.status === "failed")) return 2;
  return current.checks.some(c => c.status === "unavailable")
    || ("changes" in report && report.changes.some(c => ["unavailable", "incomparable"].includes(c.outcome))) ? 3 : 0;
}
