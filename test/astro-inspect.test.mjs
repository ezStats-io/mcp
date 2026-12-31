import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/stdio.js', import.meta.url));

test('Astro inspection reports local hints without evaluating or editing the project', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ezstats-astro-inspect-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = join(directory, 'web');
  const layouts = join(app, 'src', 'layouts');
  await mkdir(layouts, { recursive: true });
  await writeFile(join(app, 'package.json'), JSON.stringify({ dependencies: { astro: '^5.4.0' } }));
  const config = 'throw new Error("This config must never be evaluated");';
  await writeFile(join(app, 'astro.config.mjs'), config);
  await writeFile(join(app, 'pnpm-lock.yaml'), '');
  await writeFile(join(layouts, 'Base.astro'), [
    '---',
    'import { ClientRouter } from "astro:transitions";',
    '---',
    '<ClientRouter />',
    '<script src="https://ezstats.io/js/ezstats.js" data-token="never-print-this"></script>',
    '<script src="https://www.googletagmanager.com/gtag/js?id=G-123456789"></script>',
    '<form action="/quote"><button>Send</button></form>',
  ].join('\n'));
  const outside = join(directory, 'outside.astro');
  await writeFile(outside, '<!-- Cookiebot -->');
  await symlink(outside, join(layouts, 'Outside.astro'));

  const output = execFileSync(process.execPath, [cli, 'astro', 'inspect', '--project', app], { encoding: 'utf8' });
  assert.doesNotMatch(output, /never-print-this|G-123456789|This config must never be evaluated|outside\.astro/i);
  const result = JSON.parse(output);
  assert.equal(result.status, 'inspected');
  assert.equal(result.project.astro_version_range, '^5.4.0');
  assert.deepEqual(result.project.config_files, ['astro.config.mjs']);
  assert.deepEqual(result.project.lockfiles_at_project_root, ['pnpm-lock.yaml']);
  for (const signal of ['clientRouter', 'ezstats', 'googleAnalytics', 'form']) {
    assert.deepEqual(result.project.evidence_files[signal], [join('src', 'layouts', 'Base.astro')]);
  }
  assert.deepEqual(result.project.evidence_files.consent, []);
  assert.equal(await readFile(join(app, 'astro.config.mjs'), 'utf8'), config);
  assert.deepEqual((await readdir(app)).sort(), ['astro.config.mjs', 'package.json', 'pnpm-lock.yaml', 'src']);

  const workspace = spawnSync(process.execPath, [cli, 'astro', 'inspect'], { cwd: directory, encoding: 'utf8' });
  assert.equal(workspace.status, 2);
  assert.equal(JSON.parse(workspace.stdout).code, 'astro_project_required');
});

test('Astro inspection sends bounded results and errors as JSON', async t => {
  const app = await mkdtemp(join(tmpdir(), 'ezstats-astro-limited-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  await writeFile(join(app, 'package.json'), JSON.stringify({ devDependencies: { astro: 'https://username:secret@example.test/private.tgz' } }));
  await mkdir(join(app, 'src'));
  await writeFile(join(app, 'src', 'big.astro'), 'ClientRouter '.repeat(25_000));
  const args = [cli, 'astro', 'inspect', '--project', app];
  const output = execFileSync(process.execPath, args, { encoding: 'utf8' });
  assert.doesNotMatch(output, /secret/);
  const { project } = JSON.parse(output);
  assert.equal(project.astro_version_range, null);
  assert.equal(project.source_scan, 'limited');
  assert.deepEqual(project.evidence_files.clientRouter, []);

  const invalid = spawnSync(process.execPath, [...args, '--unknown'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).code, 'invalid_arguments');
  assert.equal(invalid.stderr, '');
});
