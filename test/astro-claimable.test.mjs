import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claimableCli } from '../dist/astro/claimable.js';

const site = '00000000-0000-4000-8000-000000000001';
const origin = 'https://fixture.example';
const collector = 'https://collector.example';

test('an anonymous CLI provisions private state and exports only fixture credentials', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ezstats-claimable-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const statePath = join(dir, 'runner.json');
    const fixturePath = join(dir, 'fixture.json');
    const captured = [];
    t.mock.method(console, 'log', line => captured.push(line));
    const secrets = {
        setup_token: 'a'.repeat(64),
        proof_token: 'b'.repeat(64),
        fixture_secret: 'c'.repeat(64),
    };
    const api = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, collector + '/api/v1/astro/claimable-sites');
        assert.equal(options.headers.Authorization, undefined);
        assert.equal(options.redirect, 'error');
        assert.deepEqual(JSON.parse(options.body), { origin });
        return Response.json({
            success: true,
            site_id: site,
            origin,
            proof_path: `/.well-known/ezstats-claim-${site}.json`,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            ...secrets,
        }, { status: 201 });
    });
    const start = ['start', '--site', origin, '--collector', collector, '--state', statePath];
    assert.equal(await claimableCli(start), 0);
    assert.equal(await claimableCli(start), 2);
    assert.equal(api.mock.callCount(), 1, 'an existing state file prevents duplicate provisioning');
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);

    assert.equal(await claimableCli(['fixture', '--state', statePath, '--output', fixturePath]), 0);
    assert.equal((await stat(fixturePath)).mode & 0o777, 0o600);
    const runner = JSON.parse(await readFile(statePath, 'utf8'));
    const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
    assert.equal(runner.setup_token, secrets.setup_token);
    assert.equal(fixture.setup_token, undefined);
    assert.equal(fixture.fixture_secret, secrets.fixture_secret);
    assert.equal(fixture.proof_token, secrets.proof_token);
    assert.equal(await claimableCli(['claim', '--state', statePath]), 2);
    assert.equal(JSON.parse(captured.at(-1)).code, 'collector_mismatch');
    assert.equal(api.mock.callCount(), 1, 'claim requires explicit confirmation before a custom collector receives an owner key');
    for (const secret of Object.values(secrets)) assert(!captured.join('\n').includes(secret));

    const ownerBefore = process.env.EZSTATS_API_KEY;
    process.env.EZSTATS_API_KEY = 'test-only-owner-token';
    t.after(() => {
        if (ownerBefore === undefined) delete process.env.EZSTATS_API_KEY;
        else process.env.EZSTATS_API_KEY = ownerBefore;
    });
    const publicToken = 'ez_' + 'T'.repeat(32);
    let returnedSite = '00000000-0000-4000-8000-000000000009';
    api.mock.mockImplementation(async (url, options) => {
        assert.equal(url, collector + '/api/v1/astro/claimable-sites/' + site + '/claim');
        assert.equal(options.headers.Authorization, 'Bearer test-only-owner-token');
        assert.deepEqual(JSON.parse(options.body), { setup_token: secrets.setup_token });
        return Response.json({ success: true, site_id: returnedSite, tracking_token: publicToken });
    });
    const claim = ['claim', '--state', statePath, '--collector', collector];
    assert.equal(await claimableCli(claim), 2);
    assert.equal(JSON.parse(captured.at(-1)).code, 'invalid_claim_response');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), runner);
    returnedSite = site;
    assert.equal(await claimableCli(claim), 0);
    assert.equal(JSON.parse(captured.at(-1)).unchanged, false);
    const claimed = JSON.parse(await readFile(statePath, 'utf8'));
    assert.deepEqual(claimed, { schema_version: 1, site_id: site, origin, collector, tracking_token: publicToken });
    assert.equal((await stat(statePath)).mode & 0o777, 0o600);
    assert.equal(await claimableCli(claim), 0);
    assert.equal(JSON.parse(captured.at(-1)).unchanged, true);
    assert.equal(api.mock.callCount(), 3, 'repeat claim makes no network request');
    assert(!captured.join('\n').includes(publicToken));
});
