import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../dist/stdio.js', import.meta.url));
const canonical = 'https://studio.example.test';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ezstats-installer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'astro.config.mjs');
  const manifest = JSON.stringify({ dependencies: {
    astro: '^7.5.2', ...(options.dependency === false ? {} : { '@ezstats/astro': 'file:../ezstats-astro' }),
  } });
  await writeFile(join(root, 'package.json'), manifest);
  await mkdir(join(root, 'src'));
  if (options.source) await writeFile(join(root, 'src', 'consent.astro'), options.source);
  if (options.config !== undefined) await writeFile(config, options.config);
  const run = (command, ...args) => {
    const result = spawnSync(process.execPath, [cli, 'astro', command, '--project', root, ...args], { encoding: 'utf8' });
    assert.equal(result.stderr, '');
    return { exit: result.status, output: JSON.parse(result.stdout) };
  };
  return { config, root, run, manifest, read: () => readFile(config, 'utf8') };
}

test('dry run, apply, repeat and uninstall preserve a CRLF config and an existing consent bridge', async t => {
  const original = [
    "import { defineConfig as configure } from 'astro/config';",
    'const provider = { name: "analytics-provider" };',
    '// unrelated private config comment',
    `export default configure({ site: '${canonical}', base: '/services', integrations: [provider] });`,
    '',
  ].join('\r\n');
  const { read, run, config, root, manifest } = await fixture(t, {
    config: original,
    source: "<p>Try the ezStats setup here.</p><script>window.ezStatsAstroConsent = true; document.dispatchEvent(new Event('ezstats:astro-consent'));</script>",
  });
  const args = ['--path', '/services/', '--path', '/services/quote/'];
  const { exit, output } = run('init', ...args, '--dry-run');
  assert.equal(exit, 0);
  assert.equal(output.status, 'planned');
  assert.equal(output.edits.length, 2);
  assert.ok(!JSON.stringify(output).includes('private config comment'));
  assert.ok(output.edits.every(edit => edit.remove === ''));
  assert.equal(await read(), original);

  assert.equal(run('init', ...args).output.status, 'applied');
  const installed = await read();
  assert.match(installed, /process\.env\.EZSTATS_TRACKING_TOKEN/);
  assert.match(installed, /analytics-provider/);
  assert.equal(run('init', '--path', '/services/quote', '--path', '/services').output.status, 'unchanged');
  assert.equal(await read(), installed);

  const updated = installed.replace("base: '/services'", "base: '/new-base'") + '// later edit\r\n';
  await writeFile(config, updated);
  assert.equal(run('init').output.code, 'invalid_path');
  assert.equal(run('uninstall', '--dry-run').output.status, 'planned');
  assert.equal(await read(), updated);
  assert.equal(run('uninstall').output.status, 'applied');
  assert.equal(await read(), original.replace("base: '/services'", "base: '/new-base'") + '// later edit\r\n');
  assert.equal(run('uninstall').output.status, 'unchanged');
  assert.equal(await readFile(join(root, 'package.json'), 'utf8'), manifest);
});

test('can plan a new config before dependency install and remove a generated config', async t => {
  const args = ['--site', canonical, '--path', '/'];
  const { read, run, root } = await fixture(t, { dependency: false });
  assert.equal(run('init', ...args, '--dry-run').output.operation, 'create');
  assert.equal(run('init', ...args).output.code, 'integration_dependency_required');
  await assert.rejects(read(), { code: 'ENOENT' });
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { astro: '7.5.2', '@ezstats/astro': 'file:./package' } }));
  assert.equal(run('init', ...args).output.operation, 'create');
  assert.equal(run('uninstall').output.operation, 'delete');
  await assert.rejects(read(), { code: 'ENOENT' });
});

test('leaves existing tracking, unsupported config, and manually edited blocks intact', async t => {
  const args = ['--site', canonical, '--path', '/'];
  const legacy = await fixture(t, {
    config: 'export default {};\n', source: '<script src="https://go.ezstats.io/js/ezstats.v3.js"></script>',
  });
  assert.equal(legacy.run('init', ...args).output.code, 'existing_ezstats');
  assert.equal(await legacy.read(), 'export default {};\n');

  const alias = await fixture(t, {
    config: 'export default {};\n', source: '<script src="https://go.ezstats.io/js/s.js"></script>',
  });
  assert.equal(alias.run('init', ...args).output.code, 'existing_ezstats');

  const legacyConfig = await fixture(t, { config: 'import "./ezstats.v3.js";\nexport default {};\n' });
  assert.equal(legacyConfig.run('init', ...args).output.code, 'existing_ezstats');

  const dynamic = await fixture(t, { config: 'export default { ...config };\n' });
  assert.equal(dynamic.run('init', ...args).output.code, 'unsupported_config');
  assert.equal(await dynamic.read(), 'export default { ...config };\n');

  const managed = await fixture(t, { config: 'export default {};\n' });
  assert.equal(managed.run('init', ...args).output.status, 'applied');
  const modified = (await managed.read()).replace('EZSTATS_TRACKING_TOKEN', 'DIFFERENT_TOKEN_NAME');
  await writeFile(managed.config, modified);
  assert.equal(managed.run('uninstall').output.code, 'managed_config_changed');
  assert.equal(await managed.read(), modified);
});
