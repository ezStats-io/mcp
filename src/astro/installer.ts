import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { configNames, inspectProject, readBoundedFile } from "./inspect.js";

const integrationPackage = "@ezstats/astro";
const binding = "ezstatsManagedIntegration";
const marker = "ezstats:astro/v1";
const skeleton = "export default {};\n";
const sha = (source: string) => createHash("sha256").update(source).digest("hex");

class ReviewRequired extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function review(code: string, message: string): never {
  throw new ReviewRequired(code, message);
}

function parse(file: string, text: string) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if ((ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
    review("unsupported_config", "Fix the config syntax before applying or removing the integration.");
  }
  return ast;
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const matches = object.properties.filter(node => node.name &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === name);
  if (matches.length > 1 || (matches[0] && !ts.isPropertyAssignment(matches[0]))) {
    review("unsupported_config", "Use a single literal config property for site, base, and integrations.");
  }
  return (matches[0] as ts.PropertyAssignment | undefined)?.initializer;
}

function getConfig(file: string, text: string) {
  const ast = parse(file, text);
  const exports = ast.statements.filter(ts.isExportAssignment);
  if (exports.length !== 1 || exports[0].isExportEquals) {
    review("unsupported_config", "A single default export of a config object is required.");
  }
  let object = exports[0].expression;
  if (ts.isCallExpression(object) && object.arguments.length === 1 && ts.isIdentifier(object.expression)) {
    const callee = object.expression.text;
    const hasImport = ast.statements.filter(ts.isImportDeclaration).some(node =>
      ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "astro/config" &&
      node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.some(item =>
        item.name.text === callee && (item.propertyName ?? item.name).text === "defineConfig"));
    if (hasImport) object = object.arguments[0];
  }
  if (!ts.isObjectLiteralExpression(object) || object.properties.some(node =>
    ts.isSpreadAssignment(node) || (node.name && ts.isComputedPropertyName(node.name)))) {
    review("unsupported_config", "Use a literal Astro config object without computed or spread properties, or install manually.");
  }
  const integrations = property(object, "integrations");
  if (integrations && (!ts.isArrayLiteralExpression(integrations) || integrations.elements.some(ts.isSpreadElement))) {
    review("unsupported_config", "The integrations property needs to be a literal array without spreads.");
  }
  return { ast, object, integrations, exportNode: exports[0] };
}

function fixedPath(value: string): string {
  if (value.length > 499 || !/^\/[A-Za-z0-9._~/-]*$/.test(value) ||
      value.includes("//") || value.split("/").some(part => part === "." || part === "..")) {
    review("invalid_path", "Use a fixed public path without a query, fragment, or personal data.");
  }
  return value.replace(/\/$/, "") || "/";
}

function siteUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || /[?#\s\\]/.test(value)) {
    review("invalid_site", "Use the canonical HTTPS URL without credentials, query, or fragment.");
  }
  return url;
}

function literal(expression: ts.Expression | undefined, name: string): string | undefined {
  if (expression && !ts.isStringLiteral(expression)) {
    review("unsupported_config", `Use a string literal for Astro config.${name}, or install manually.`);
  }
  return expression?.text;
}

type Edit = { offset: number; remove: string; insert: string };
type Options = { site?: string; path: string[]; collector?: string };

function managedBlocks(text: string) {
  const pattern = /\r?\n\/\* ezstats:astro\/v1 (import|properties|entry) (absent|[a-f0-9]{64}) ([a-f0-9]{64}) \*\/\r?\n([\s\S]*?)\/\* ezstats:astro\/v1 end \1 \*\/\r?\n/g;
  const blocks = [...text.matchAll(pattern)];
  if (text.split(marker).length - 1 !== blocks.length * 2 ||
      (blocks.length && (!blocks.some(block => block[1] === "import") || blocks.length < 2 ||
        new Set(blocks.map(block => block[1])).size !== blocks.length ||
        new Set(blocks.map(block => block[2])).size !== 1 ||
        blocks.some(block => sha(block[4]) !== block[3])))) {
    review("managed_config_changed", "Review the edited ezStats config blocks before running init or uninstall.");
  }
  return blocks;
}

function applyEdits(text: string, edits: Edit[]) {
  for (const edit of [...edits].sort((a, b) => b.offset - a.offset)) {
    text = text.slice(0, edit.offset) + edit.insert + text.slice(edit.offset + edit.remove.length);
  }
  return text;
}

function plan(file: string, existing: string | null, command: string, options: Options) {
  const text = existing ?? skeleton;
  const blocks = managedBlocks(text);
  const removals = blocks.map(block => ({ offset: block.index, remove: block[0], insert: "" }));
  const clean = applyEdits(text, removals);
  if (command === "uninstall") {
    if (!blocks.length) return { edits: [], result: existing };
    const ast = parse(file, clean);
    if (containsBinding(ast) || clean.includes(integrationPackage)) {
      review("integration_still_referenced", "Review references outside the installer-owned blocks before uninstalling.");
    }
    const result = blocks[0][2] === "absent" && clean === skeleton ? null : clean;
    return { edits: removals, result };
  }

  const { ast, object, integrations, exportNode } = getConfig(file, text);
  const currentSite = literal(property(object, "site"), "site");
  const site = siteUrl(currentSite ?? options.site ?? "");
  if (options.site && siteUrl(options.site).href.replace(/\/$/, "") !== site.href.replace(/\/$/, "")) {
    review("site_mismatch", "The requested site differs from the existing Astro site setting.");
  }
  const base = fixedPath(literal(property(object, "base"), "base") ?? "/");
  if (site.pathname !== "/" && fixedPath(site.pathname) !== base) {
    review("site_mismatch", "Match the site URL path to the Astro base setting.");
  }
  const paths = [...new Set(options.path.map(fixedPath))].sort();
  const withinBase = (path: string) => base === "/" || path === base || path.startsWith(base + "/");
  const collector = options.collector ? siteUrl(options.collector) : null;
  if (collector && collector.pathname !== "/") review("invalid_collector", "Use the HTTPS collector origin without a path.");

  if (blocks.length) {
    const registration = integrations?.elements.find(item =>
      ts.isCallExpression(item) && ts.isIdentifier(item.expression) && item.expression.text === binding);
    const values = registration && ts.isCallExpression(registration) && registration.arguments[0];
    const installedPaths = values && ts.isObjectLiteralExpression(values) && property(values, "paths");
    const installedCollector = values && ts.isObjectLiteralExpression(values) && literal(property(values, "collectorOrigin"), "collectorOrigin");
    if (!installedPaths || !ts.isArrayLiteralExpression(installedPaths)) {
      review("managed_config_changed", "Review the installed ezStats path configuration.");
    }
    const configuredPaths = installedPaths.elements.map(item => fixedPath(literal(item, "paths") ?? "")).sort();
    if (!configuredPaths.every(withinBase)) {
      review("invalid_path", "Uninstall and select approved public paths under the current Astro base path.");
    }
    if ((paths.length && JSON.stringify(paths) !== JSON.stringify(configuredPaths)) ||
      (collector && collector.origin !== (installedCollector || "https://go.ezstats.io"))) {
      review("managed_config_changed", "Review the current registration. To change installer options, uninstall and plan the new configuration.");
    }
    return { edits: [], result: existing };
  }

  if (text.includes(integrationPackage) || containsBinding(ast)) {
    review("existing_ezstats", "Review and reuse or remove the existing ezStats registration before running init.");
  }
  if (!paths.length || !paths.every(withinBase)) {
    review("invalid_path", "Specify an approved public --path including the configured Astro base path.");
  }

  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const original = existing === null ? "absent" : sha(existing);
  const edits: Edit[] = [];
  function add(offset: number, kind: string, content: string) {
    const body = content + newline;
    edits.push({ offset, remove: "", insert: `${newline}/* ${marker} ${kind} ${original} ${sha(body)} */${newline}${body}/* ${marker} end ${kind} */${newline}` });
  }
  const settings = `{ trackingToken: process.env.EZSTATS_TRACKING_TOKEN, paths: ${JSON.stringify(paths)}${collector ? `, collectorOrigin: ${JSON.stringify(collector.origin)}` : ""} }`;
  const call = `${binding}(${settings})`;
  add(exportNode.getStart(), "import", `import ${binding} from "${integrationPackage}";`);
  const properties = [
    ...(!currentSite ? [`  site: ${JSON.stringify(site.pathname === "/" ? site.origin : site.href)},`] : []),
    ...(!integrations ? [`  integrations: [${call}],`] : []),
  ];
  if (properties.length) add(object.getStart() + 1, "properties", properties.join(newline));
  if (integrations) add(integrations.getStart() + 1, "entry", `  ${call},`);
  const result = applyEdits(text, edits);
  getConfig(file, result);
  return { edits, result };
}

function containsBinding(node: ts.Node): boolean {
  return (ts.isIdentifier(node) && node.text === binding) || ts.forEachChild(node, containsBinding) === true;
}

async function statOrNull(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function writeConfig(path: string, before: string | null, after: string | null) {
  const temp = path + "." + randomUUID() + ".tmp";
  const info = await statOrNull(path);
  const current = info?.isFile() ? await readBoundedFile(path) : null;
  if ((info && current === null) || current !== before) review("config_changed", "The Astro config changed. Re-run the dry run.");
  if (after === null) {
    await unlink(path);
    return;
  }
  const file = await open(temp, "wx", info ? info.mode & 0o777 : 0o644);
  try {
    try { await file.writeFile(after); await file.sync(); } finally { await file.close(); }
    if (before === null) await link(temp, path);
    else {
      if (await readBoundedFile(path) !== before) review("config_changed", "The Astro config changed. Re-run the dry run.");
      await rename(temp, path);
    }
  } finally { await unlink(temp).catch(() => {}); }
}

export async function installerCli(args: string[]): Promise<number> {
  let lock: Awaited<ReturnType<typeof open>> | undefined;
  let lockPath = "";
  try {
    const { positionals, values } = parseArgs({
      args, allowPositionals: true,
      options: {
        project: { type: "string", default: "." },
        site: { type: "string" }, path: { type: "string", multiple: true, default: [] },
        collector: { type: "string" }, "dry-run": { type: "boolean" }, json: { type: "boolean" },
      },
    });
    const [command] = positionals;
    if (positionals.length !== 1 || (command === "uninstall" && (values.site || values.path.length || values.collector))) {
      review("invalid_arguments", "Use astro init or astro uninstall with --project and optional --dry-run.");
    }
    const root = await realpath(values.project);
    lockPath = join(root, ".ezstats-astro-install.lock");
    if (!values["dry-run"]) lock = await open(lockPath, "wx", 0o600);
    const config = await Promise.all(configNames.map(async name => ({ name, info: await statOrNull(join(root, name)) })));
    const files = config.filter(item => item.info);
    if (files.length > 1 || (files[0] && (!files[0].info?.isFile() || /\.(cjs|cts)$/.test(files[0].name)))) {
      review("unsupported_config", "Select one regular Astro ESM config file, or install manually.");
    }
    const file = files[0]?.name ?? "astro.config.mjs";
    const path = join(root, file);
    const existing = files[0] ? await readBoundedFile(path) : null;
    if (files[0] && existing === null) review("unsupported_config", "Use a config file smaller than 256 KiB.");
    if (command === "init") {
      const inspection = await inspectProject(root);
      if (!inspection) review("astro_project_required", "Select the Astro app directory containing its package.json.");
      if (inspection.evidence_files.ezstats.some(name => name !== file) ||
          (inspection.evidence_files.ezstats.includes(file) && !existing?.includes(marker))) {
        review("existing_ezstats", "Review existing ezStats tracking before installing.");
      }
    }
    const change = plan(file, existing, command, values);
    if (command === "init" && !values["dry-run"] && change.edits.length) {
      const manifest = JSON.parse(await readBoundedFile(join(root, "package.json")) ?? "{}");
      if (typeof (manifest.dependencies?.[integrationPackage] ?? manifest.devDependencies?.[integrationPackage]) !== "string") {
        review("integration_dependency_required", "Install @ezstats/astro using the project's package manager, then retry.");
      }
    }
    if (!values["dry-run"] && change.result !== existing) await writeConfig(path, existing, change.result);
    const source = existing ?? skeleton;
    console.log(JSON.stringify({
      schema_version: 1,
      status: change.result === existing ? "unchanged" : values["dry-run"] ? "planned" : "applied",
      file, operation: change.result === existing ? "none" : change.result === null ? "delete" : existing === null ? "create" : "update",
      ...(existing === null && change.result !== null ? { contents: change.result } : {}),
      edits: change.edits.map(edit => {
        const lines = source.slice(0, edit.offset).split("\n");
        return { line: lines.length, column: lines.at(-1)!.length + 1, insert: edit.insert, remove: edit.remove };
      }),
    }, null, 2));
    return 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = error instanceof ReviewRequired ? error : code === "EEXIST"
      ? new ReviewRequired("install_in_progress", "An installer operation or config file already exists. Check the project and retry.")
      : null;
    console.log(JSON.stringify(reason ? { schema_version: 1, status: "action_required", code: reason.code, next: reason.message }
      : { schema_version: 1, status: "failed", code: code?.startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "installer_error" }));
    return reason ? 2 : 1;
  } finally {
    if (lock) {
      await lock.close();
      await unlink(lockPath);
    }
  }
}
