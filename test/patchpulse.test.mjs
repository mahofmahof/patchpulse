import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { analyze, aggregate, normalizeReview } from '../src/analyzer.mjs';
import { loadGit, loadPR, loadSource, parsePR, prepareDiff } from '../src/diff.mjs';
import { toMarkdown, toSarif } from '../src/exporters.mjs';
import { parseReviewJSON, streamReview, telemetry } from '../src/fireworks.mjs';
import { sampleSource } from '../src/samples.mjs';
import { createApp } from '../src/server.mjs';

const delta = (file = 'src/a.mjs', body = '-old\n+new', header = '@@ -10 +10 @@') => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${header}\n${body}\n`;
const patch = delta();
const raw = { kind: 'raw', title: 'A patch', diff: patch };
const offline = async () => ({ key: null, source: 'offline' });
const promptKey = 'dummy-credential-never-persist';
const mockMetrics = telemetry({ elapsed: 500, first: 100, last: 400, firstVisible: 130, usage: { completion_tokens: 61, prompt_tokens: 100, cost: 0.0001 } });

async function withServer(options, run) {
  const server = createApp({ credentials: offline, ...options }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('parses GitHub URLs and shorthand, with strict origin and path validation', () => {
  const expected = { owner: 'an-owner', repo: 'a.repo', number: 42, url: 'https://github.com/an-owner/a.repo/pull/42' };
  assert.deepEqual(parsePR('an-owner/a.repo#42'), expected);
  assert.deepEqual(parsePR(`${expected.url}?x=1#comment`), expected);
  for (const bad of ['https://github.com.evil.test/a/b/pull/1', 'https://github.com@evil.test/a/b/pull/1', 'http://github.com/a/b/pull/1', 'a/..#2', 'a/b#0', 'a/b#9007199254740995']) assert.throws(() => parsePR(bad));
});

test('loads GitHub PR metadata and a diff through a same-origin rename redirect', async () => {
  const calls = [];
  const info = await loadPR('an-owner/old#5', { fetchImpl: async (url, req) => {
    calls.push([url.pathname, req.headers.Accept, req.redirect]);
    if (url.pathname.startsWith('/repos/')) return new Response(null, { status: 301, headers: { Location: 'https://api.github.com/repositories/12/pulls/5' } });
    return req.headers.Accept.endsWith('.diff') ? new Response(patch) : Response.json({ title: 'PR title', head: { sha: 'abc' } });
  } });
  assert.equal(info.diff, patch);
  assert.equal(info.title, 'PR title');
  assert.equal(info.head, 'abc');
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call[2] === 'manual'));
  await assert.rejects(loadPR('a/b#1', { fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'https://example.test/repos/a/b/pulls/1' } }) }), /unsupported PR redirect/);
});

test('maps new-side line numbers and handles quoted file names', () => {
  const diff = 'diff --git "a/src/caf\\303\\251.mjs" "b/src/caf\\303\\251.mjs"\n--- "a/src/caf\\303\\251.mjs"\n+++ "b/src/caf\\303\\251.mjs"\n@@ -4,3 +8,3 @@\n first\n-removed\n+added\n last\n';
  const prepared = prepareDiff(diff);
  assert.deepEqual([...prepared.locations.get('src/café.mjs')], [8, 9, 10]);
  assert.match(prepared.chunks[0], /@@ -4,3 \+8,3 @@/);
  assert.equal(prepared.stats.truncatedFiles, 0);
  assert.deepEqual([...prepareDiff('--- a/a\n+++ b/a\n@@ -2 +2 @@\n-1\n+2\n').locations.get('a')], [2]);
});

test('filters lockfiles, minified files and binary diffs separately', () => {
  const diff = patch + ['package-lock.json', 'folder/Cargo.lock', 'yarn.lock', 'pnpm-lock.yaml', 'x.min.js'].map(p => delta(p)).join('') + 'diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n';
  const { chunks, stats } = prepareDiff(diff);
  assert.deepEqual(stats.reasons, { lockfile: 4, minified: 1, binary: 1, noHunks: 0 });
  assert.equal(stats.skippedFiles, 6);
  assert.deepEqual(chunks, [patch]);
});

test('chunks at hunks and clips oversized hunks only at line boundaries', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `+row ${i} ${'x'.repeat(30)}`).join('\n');
  const diff = delta('big.txt', lines, '@@ -0,0 +1,20 @@') + patch + delta('another.txt');
  const { chunks, stats, locations } = prepareDiff(diff, { maxChars: 400, chunkChars: 250, maxChunks: 2 });
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every(c => c.endsWith('\n') && c.length <= 250));
  assert.equal(stats.clippedHunks, 1);
  assert.ok(stats.reviewChars <= 400);
  assert.match(chunks[0], /@@ -0,0 \+1,20 @@/);
  assert.ok(locations.get('big.txt').size < 20);
  assert.ok(locations.get('src/a.mjs').has(10));
});

test('loads presets and falls back to a bundled PR snapshot', async () => {
  for (const id of ['percolator', 'defi', 'auth']) assert.ok(prepareDiff(sampleSource(id).diff).stats.reviewedFiles);
  const sample = await loadSource({ sample: 'percolator' }, { fetchImpl: async () => new Response(null, { status: 429 }) });
  assert.equal(sample.snapshot, true);
  assert.match(sample.warning, /rate limit/i);
});

test('loads local staged, unstaged and commit-range diffs without invoking a shell', async t => {
  const git = promisify(execFile);
  try { await git('git', ['--version']); } catch { return t.skip('git unavailable'); }
  const cwd = await mkdtemp(join(tmpdir(), 'patchpulse-test-'));
  try {
    const run = (...args) => git('git', args, { cwd });
    await run('init', '-q');
    await run('config', 'user.email', 'fixture@example.test');
    await run('config', 'user.name', 'PatchPulse Test');
    await run('config', 'commit.gpgsign', 'false');
    const file = join(cwd, 'a.txt');
    await writeFile(file, 'first\n'); await run('add', 'a.txt'); await run('commit', '-qm', 'initial');
    await writeFile(file, 'second\n'); await run('add', 'a.txt');
    assert.match((await loadGit('staged', cwd)).diff, /\+second/);
    await run('commit', '-qm', 'second');
    assert.match((await loadGit('HEAD~1..HEAD', cwd)).diff, /\+second/);
    await writeFile(file, 'third\n');
    assert.match((await loadGit(undefined, cwd)).diff, /\+third/);
    await assert.rejects(loadGit('--output=oops', cwd), /git ref/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('extracts complete fenced JSON and rejects partial output', () => {
  const valid = { summary: 'A "quoted } brace"', findings: [] };
  assert.deepEqual(parseReviewJSON(`text\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``), valid);
  assert.equal(parseReviewJSON('{"findings":[{"title":"partial"}'), null);
  assert.equal(parseReviewJSON('not a review'), null);
  assert.deepEqual(parseReviewJSON('{"summary":"keep ,}","findings":[1,],}'), { summary: 'keep ,}', findings: [1] });
});

test('normalization drops hallucinated locations and wrong-pass fields', () => {
  const { locations } = prepareDiff(patch);
  const finding = { file: 'src/a.mjs', line: '10', title: 'Defense', severity: 'high', description: 'Tighten checks.' };
  const review = normalizeReview({ findings: [finding, { ...finding, line: 11 }, { ...finding, file: '/tmp/a' }, null], tests: [finding] }, locations, 'security');
  assert.equal(review.findings.length, 1);
  assert.equal(review.findings[0].severity, 'HIGH');
  assert.equal(review.findings[0].line, 10);
  assert.deepEqual(review.tests, []);
});

test('calculates throughput, parallel speedup and savings using reported usage', () => {
  assert.equal(mockMetrics.tokensPerSecond, 200);
  assert.equal(mockMetrics.firstVisibleMs, 130);
  const t = aggregate(Array.from({ length: 3 }, () => ({ status: 'done', calls: [mockMetrics] })), 600);
  assert.equal(t.wallMs, 600);
  assert.equal(t.outputTokens, 183);
  assert.equal(t.tokensPerSecond, 305);
  assert.equal(t.parallelSpeedup, 2.5);
  assert.equal(t.fastestTTFT, 100);
  assert.equal(t.frontierMs, 3050);
  assert.equal(t.timeSavingsMs, 2450);
  assert.ok(Math.abs(t.costSavings - 0.002445) < 1e-10);
  assert.equal(aggregate([], 100).estimatedCost, null);
  assert.equal(telemetry({ elapsed: 300 }).outputTokens, null);
});

test('reads split SSE frames and requests streamed usage without exposing its key', async () => {
  const chunks = [
    ': ping\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\ndat',
    'a: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
    'data: {"choices":[],"usage":{"completion_tokens":4,"prompt_tokens":10,"cost":0.00002}}\n\ndata: [DONE]\n\n',
  ];
  const enc = new TextEncoder(), first = [];
  const report = await streamReview({ key: promptKey, model: 'model', messages: [], onToken: n => first.push(n), fetchImpl: async (url, req) => {
    assert.equal(new URL(url).hostname, 'api.fireworks.ai');
    assert.equal(req.redirect, 'error');
    assert.equal(req.headers.Authorization, `Bearer ${promptKey}`);
    assert.equal(JSON.parse(req.body).stream_options.include_usage, true);
    return new Response(new ReadableStream({ start(c) { chunks.forEach(s => c.enqueue(enc.encode(s))); c.close(); } }), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  assert.equal(first.length, 1);
  assert.ok(report.telemetry.firstVisibleMs >= report.telemetry.ttftMs);
  assert.equal(report.content, 'OK');
  assert.equal(report.telemetry.outputTokens, 4);
  assert.ok(!JSON.stringify(report).includes(promptKey));
});

test('sanitizes model errors and handles rate limits and timeouts', async () => {
  const params = { key: promptKey, model: 'model', messages: [] };
  await assert.rejects(streamReview({ ...params, fetchImpl: async () => new Response(promptKey, { status: 429 }) }), e => /rate limit/i.test(e.message) && !e.message.includes(promptKey));
  await assert.rejects(streamReview({ ...params, timeoutMs: 5, fetchImpl: async (_url, { signal }) => {
    const keepAlive = setTimeout(() => {}, 100);
    try { await once(signal, 'abort'); throw new Error(promptKey); } finally { clearTimeout(keepAlive); }
  } }), /timed out/);
});

test('starts all three passes before any stream closes and redacts known credentials', async () => {
  const start = [];
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const report = await analyze({ ...raw, title: promptKey, diff: patch.replace('+new', `+${promptKey}`) }, { credentials: { key: promptKey, source: 'byok' }, client: async ({ messages }) => {
    assert.ok(!JSON.stringify(messages).includes(promptKey));
    start.push(messages[0].content);
    if (start.length === 3) release();
    await barrier;
    return { content: JSON.stringify({ summary: promptKey, findings: [], tests: [] }), telemetry: mockMetrics };
  } });
  assert.equal(start.length, 3);
  assert.ok(report.telemetry.complete);
  assert.ok(!JSON.stringify(report).includes(promptKey));
});

test('returns a partial report when one model pass returns incomplete JSON', async () => {
  const report = await analyze(raw, { credentials: { key: promptKey, source: 'byok' }, client: async ({ messages }) => ({
    content: messages[0].content.includes('Identify missing branch coverage') ? '{"tests":[' : '{"findings":[]}', telemetry: mockMetrics,
  }) });
  assert.deepEqual(report.passes.map(x => x.status), ['done', 'done', 'failed']);
  assert.equal(report.telemetry.complete, false);
  assert.match(report.passes[2].warnings[0], /complete review JSON/);
});

test('exports SARIF locations and a copy-ready Markdown PR review', async () => {
  const report = await analyze(sampleSource('auth'), { offline: true });
  const sarif = toSarif(report);
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 2);
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/report-policy.mjs');
  assert.match(toMarkdown(report), /## PatchPulse review/);
  assert.match(toMarkdown(report), /```js\nimport test/);
  assert.match(toMarkdown(report), /Offline: showing a curated sample preview/);
});

test('serves health, samples and a nonce-protected shell over loopback', async () => {
  await withServer({ credentials: async () => ({ key: promptKey, source: 'nexus' }) }, async base => {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.nexusConnected, true);
    assert.equal(health.models.length, 3);
    assert.ok(!JSON.stringify(health).includes(promptKey));
    assert.equal((await (await fetch(`${base}/api/samples`)).json()).samples.length, 3);
    const page = await fetch(base);
    assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/);
    assert.match(await page.text(), /Review the change before it ships/);
    assert.equal((await fetch(`${base}/api/health`, { headers: { Origin: 'https://example.test' } })).status, 403);
  });
});

test('serves JSON analysis, SSE progress, SARIF export and validation errors', async () => {
  await withServer({}, async base => {
    const post = (route, body, headers) => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const response = await post('/api/analyze', { sample: 'auth' });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.passes[0].status, 'preview');
    assert.equal(report.telemetry.outputTokens, null);
    const live = await post('/api/analyze', { sample: 'auth' }, { Accept: 'text/event-stream' });
    const sse = await live.text();
    for (const event of ['accepted', 'source', 'pass-start', 'pass-finish', 'result']) assert.match(sse, new RegExp(`event: ${event}\\n`));
    const exported = await post('/api/export', { format: 'sarif', report });
    assert.equal(exported.status, 200);
    assert.equal((await exported.json()).version, '2.1.0');
    assert.equal((await post('/api/analyze', { sample: 'unknown' })).status, 400);
    assert.equal((await post('/api/analyze', { diff: 'not a diff' })).status, 400);
  });
});
