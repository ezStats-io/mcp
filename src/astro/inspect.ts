import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";

export const configNames = ["astro.config.mjs", "astro.config.js", "astro.config.ts", "astro.config.mts", "astro.config.cjs", "astro.config.cts"];
const lockfiles = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
const maxFileBytes = 256 * 1024;
const maxSourceEntries = 1_000;
const sourceFile = /\.(astro|[cm]?[jt]sx?|vue|svelte|html)$/i;
const signals = {
  serverRendering: /\boutput\s*:\s*['"]server['"]|\bprerender\s*=\s*false\b/,
  staticOutput: /\boutput\s*:\s*['"]static['"]/,
  basePath: /\bbase\s*:/,
  clientRouter: /\b(?:ClientRouter|ViewTransitions)\b|astro:(?:page-load|after-swap)/,
  ezstats: /@ezstats\/astro|\bezStats(?:Consent|Token|Config)\b|\b(?:window|globalThis)\s*(?:\.\s*ezStats\b|\[\s*['"]ezStats['"]\s*\])|\bezstats(?:\.v\d+|\.min)?\.js\b|\bezstats(?:\.io)?\/(?:t|js\/s)\.js\b/i,
  googleAnalytics: /googletagmanager\.com\/gtag\/js|\bgtag\s*\(|\bG-[A-Z\d]{6,}\b/,
  googleTagManager: /googletagmanager\.com\/(?:gtm\.js|ns\.html)|\bGTM-[A-Z\d]+\b/,
  consent: /\b(?:consent|cookiebot|onetrust|cookieyes|klaro|didomi)\b|ezStatsConsent/i,
  form: /<form\b|\b(?:Astro\.actions|astro:actions)\b|getActionResult\s*\(/i,
};

async function regularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function readBoundedFile(path: string): Promise<string | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxFileBytes) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await file.read(buffer, bytesRead, buffer.length - bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    return bytesRead > stat.size ? null : buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function inspectProject(directory: string) {
  const root = await realpath(directory);
  const manifestPath = join(root, "package.json");
  const manifestSource = await regularFile(manifestPath) ? await readBoundedFile(manifestPath) : null;
  const manifest = manifestSource ? JSON.parse(manifestSource) : {};
  const version = manifest?.dependencies?.astro ?? manifest?.devDependencies?.astro;
  if (typeof version !== "string") return null;

  const presentFiles = await Promise.all([...configNames, ...lockfiles].map(async name => ({
    name,
    present: await regularFile(join(root, name)),
  })));
  const configs = presentFiles.filter(file => file.present && configNames.includes(file.name)).map(file => file.name);
  const foundLocks = presentFiles.filter(file => file.present && lockfiles.includes(file.name)).map(file => file.name);
  const evidence = Object.fromEntries(Object.keys(signals).map(signal => [signal, [] as string[]]));
  let incomplete = false;
  let scanned = 0;

  async function inspectSource(path: string) {
    const source = await readBoundedFile(path);
    if (source === null) {
      incomplete = true;
      return;
    }
    for (const [name, pattern] of Object.entries(signals)) {
      if (pattern.test(source) && evidence[name].length < 10) evidence[name].push(relative(root, path));
    }
  }

  async function scan(directory: string) {
    const entries = await opendir(directory);
    for await (const entry of entries) {
      if (++scanned > maxSourceEntries) {
        incomplete = true;
        break;
      }
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await scan(path);
      if (entry.isFile() && sourceFile.test(entry.name)) await inspectSource(path);
    }
  }

  for (const config of configs) await inspectSource(join(root, config));
  const src = join(root, "src");
  const sourceDirectory = await lstat(src).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (sourceDirectory?.isDirectory()) await scan(src);
  else incomplete = true;
  for (const matches of Object.values(evidence)) matches.sort();

  return {
    // Registry ranges are useful locally. Redact URL, git and workspace references.
    astro_version_range: version.length <= 100 && /^[\d.xX*^~<>=|+ -]+$/.test(version) ? version : null,
    config_files: configs,
    lockfiles_at_project_root: foundLocks,
    evidence_files: evidence,
    source_scan: incomplete ? "limited" : "scanned",
    manual_review: ["canonical_origin", "rendering_and_base_path", "consent_policy", "existing_trackers", "accepted_submission_signal"],
  };
}

export async function astroCli(args: string[]): Promise<number> {
  if (args[0] === "claimable") {
    const { claimableCli } = await import("./claimable.js");
    return claimableCli(args.slice(1));
  }
  if (args[0] === "init" || args[0] === "uninstall") {
    const { installerCli } = await import("./installer.js");
    return installerCli(args);
  }
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { project: { type: "string", default: "." } },
    });
    if (positionals.length !== 1 || positionals[0] !== "inspect") {
      console.log(JSON.stringify({ schema_version: 1, status: "failed", code: "invalid_arguments", usage: "ezstats-mcp astro inspect [--project <directory>]" }));
      return 1;
    }
    const project = await inspectProject(values.project);
    console.log(JSON.stringify(project
      ? { schema_version: 1, status: "inspected", project }
      : { schema_version: 1, status: "action_required", code: "astro_project_required", next: "Select the Astro app directory with --project." }, null, 2));
    return project ? 0 : 2;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    console.log(JSON.stringify({ schema_version: 1, status: "failed", code: code?.startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "project_unreadable" }));
    return 1;
  }
}
