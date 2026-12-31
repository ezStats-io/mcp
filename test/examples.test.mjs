import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { withServer } from '../examples/client.mjs';

const binary = fileURLToPath(new URL('../dist/stdio.js', import.meta.url));

test('registry binary announces the installed version and local inspection runs', () => {
  const version = spawnSync(process.execPath, [binary, '--version'], { encoding: 'utf8' });
  assert.equal(version.stdout.trim(), '0.5.1');
  const projectDir = fileURLToPath(new URL('../examples/astro', import.meta.url));
  const inspect = spawnSync(process.execPath, [binary, 'astro', 'inspect', '--project', projectDir], { encoding: 'utf8' });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.doesNotMatch(inspect.stdout, /example\.com/);
});

test('stdio initializes, lists the public tools, and disconnects without credentials', async () => {
  const names = await withServer(async client => (await client.listTools()).tools.map(tool => tool.name));
  assert.ok(names.includes('check_page'));
  assert.ok(names.includes('verify_page'));
});
