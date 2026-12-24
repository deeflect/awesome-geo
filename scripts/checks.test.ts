import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertPublicHttpUrl } from './lib.js';
import { fetchAiAccess, parseRobotsAiAccess, runSiteChecks } from './check-site.js';

test('assertPublicHttpUrl blocks private, loopback, IPv6-mapped, CGNAT, trailing-dot, and non-HTTP targets', () => {
  assert.equal(assertPublicHttpUrl('https://example.org/profile').hostname, 'example.org');
  for (const bad of [
    'http://localhost/test',
    'http://localhost./test',
    'http://metadata.google.internal./',
    'http://0.1.2.3/',
    'http://127.0.0.1/test',
    'http://100.64.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://[::]/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'file:///etc/passwd',
    'ftp://example.org/',
  ]) {
    assert.throws(() => assertPublicHttpUrl(bad), `expected ${bad} to be blocked`);
  }
});

test('parseRobotsAiAccess maps undefined robots-parser results to unknown instead of blocked', () => {
  const aiAccess = parseRobotsAiAccess(
    'https://example.org/robots.txt',
    'https://other.example.org/user/demo',
    'User-agent: *\nAllow: /\n'
  );
  assert.equal(aiAccess.oaiSearchBot, 'unknown');
  assert.equal(aiAccess.mistralaiIndex, 'unknown');
});

test('fetchAiAccess blocks redirects to private hosts before sending the hop request', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    requested.push(url);
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
  }) as typeof fetch;
  try {
    const res = await fetchAiAccess('https://example.org', 'https://example.org/u/demo');
    assert.equal(res.fetched, false);
    assert.match(res.error || '', /Blocked non-public host/);
    assert.deepEqual(requested, ['https://example.org/robots.txt']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runSiteChecks detects uppercase meta robots none and ignores www same-site links', async () => {
  const originalFetch = globalThis.fetch;
  let now = Date.now();
  const originalNow = Date.now;
  Date.now = () => (now += 1000);
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/robots.txt') return new Response(null, { status: 404 });
    if (url.hostname === 'tranco-list.eu') return Response.json({ ranks: [] });
    return new Response(
      '<html><head><meta name="ROBOTS" content="index, follow"><meta name="ROBOTS" content="NONE"></head>' +
        '<body><a href="https://www.example.org/about">Internal</a><a rel="nofollow" href="https://ext.example.net">Ext</a></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  }) as typeof fetch;
  try {
    const res = await runSiteChecks('https://example.org', 'https://example.org/u/demo');
    assert.equal(res.indexability.noindexDetected, true);
    assert.equal(res.indexability.indexable, false);
    assert.equal(res.links.outboundLinksFound, 1);
    assert.equal(res.links.linkType, 'nofollow');
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('check-data rejects invalid calendar pushedAt dates and non-array YAML', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'check-data-'));
  try {
    await mkdir(join(dir, 'data/sites'), { recursive: true });
    await mkdir(join(dir, 'data/repos'), { recursive: true });
    await writeFile(join(dir, 'data/categories.yaml'), '- id: dev\n  name: Dev\n  description: Dev\n');
    await writeFile(join(dir, 'data/repo-categories.yaml'), '- id: tools\n  name: Tools\n  description: Tools\n');
    await writeFile(join(dir, 'data/sites/dev.yaml'), 'not: an-array\n');
    await writeFile(
      join(dir, 'data/repos/tools.yaml'),
      '- name: Bad\n  repo: a/b\n  url: https://github.com/a/b\n  category: tools\n  description: Bad\n  stars: 10\n  language: TypeScript\n  type: tool\n  maintained: true\n  license: MIT\n  pushedAt: 2026-99-99\n'
    );
    const script = new URL('./check-data.ts', import.meta.url).pathname;
    const res = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), script], { cwd: dir, encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Expected top-level YAML array/);
    assert.match(res.stderr, /valid YYYY-MM-DD date/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
