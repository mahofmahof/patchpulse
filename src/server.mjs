import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyze } from './analyzer.mjs';
import { boundedText, InputError, loadSource } from './diff.mjs';
import { DEFAULT_MODEL, models, resolveKey } from './fireworks.mjs';
import { render } from './exporters.mjs';
import { samples } from './samples.mjs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const loopback = /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i;
const json = (res, status, payload) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
};
async function requestJSON(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new InputError('Send an application/json body.', 415);
  if (Number(req.headers['content-length']) > 2 * 1024 * 1024) throw new InputError('Input exceeds the 2 MiB limit.', 413);
  const text = await boundedText(req.iterator({ destroyOnReturn: false }));
  try { return JSON.parse(text); } catch { throw new InputError('Request body is not valid JSON.'); }
}
function reportShape(report) {
  return report?.source && report?.stats && report?.telemetry && Array.isArray(report.passes) && report.passes.length <= 3 && report.passes.every(pass => pass && Array.isArray(pass.findings) && Array.isArray(pass.tests) && Array.isArray(pass.warnings) && pass.findings.every(f => typeof f?.file === 'string' && Number.isSafeInteger(f.line) && f.line > 0) && pass.tests.every(t => typeof t?.file === 'string'));
}

export function createApp({ credentials = resolveKey, runAnalysis = analyze, sourceLoader = loadSource } = {}) {
  let active = 0;
  return createServer({ requestTimeout: 30_000, headersTimeout: 12_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const host = req.headers.host || '';
    if (!loopback.test(host) || (req.headers.origin && req.headers.origin !== `http://${host}`)) return json(res, 403, { error: 'PatchPulse only accepts same-origin loopback requests.' });
    const route = req.url?.split('?')[0];
    let emit, stop;
    try {
      if (route === '/' && req.method === 'GET') {
        const nonce = randomBytes(18).toString('base64');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` });
        return res.end(html.replaceAll('__CSP_NONCE__', nonce));
      }
      if (route === '/api/health' && req.method === 'GET') {
        const { key, source } = await credentials();
        return json(res, 200, { ok: true, connected: Boolean(key), nexusConnected: Boolean(key) && source === 'nexus', keySource: source, models, defaultModel: DEFAULT_MODEL });
      }
      if (route === '/api/samples' && req.method === 'GET') return json(res, 200, { samples });
      if (route === '/api/export' && req.method === 'POST') {
        const body = await requestJSON(req);
        if (!reportShape(body?.report) || !['md', 'sarif', 'json'].includes(body.format)) throw new InputError('Provide a PatchPulse report and format (md, sarif, or json).');
        const output = render(body.report, body.format);
        const type = body.format === 'md' ? 'text/markdown' : body.format === 'sarif' ? 'application/sarif+json' : 'application/json';
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Disposition': `attachment; filename="patchpulse.${body.format}"` });
        return res.end(output);
      }
      if (route === '/api/analyze' && req.method === 'POST') {
        const input = await requestJSON(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Provide an analysis request object.');
        if (active >= 2) throw new InputError('PatchPulse is busy. Retry when a review finishes.', 429);
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        if (res.destroyed) return;
        if (req.headers.accept?.includes('text/event-stream')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
          res.flushHeaders();
          emit = (kind, data) => { if (!res.destroyed && !res.writableEnded) res.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`); };
          const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n'); }, 10_000);
          stop = () => clearInterval(heartbeat);
          emit('accepted', {});
        }
        active++;
        try {
          const source = await sourceLoader(input, { signal: controller.signal });
          const byok = req.headers['x-fireworks-api-key'];
          const auth = input.offline === true ? undefined : await credentials(byok);
          const report = await runAnalysis(source, { model: input.model, byok, credentials: auth, offline: input.offline === true, signal: controller.signal, onProgress: emit });
          if (emit) { emit('result', report); return res.end(); }
          return json(res, 200, report);
        } finally { active--; }
      }
      return json(res, 404, { error: 'Route not found.' });
    } catch (error) {
      if (res.destroyed) return;
      const message = error instanceof InputError ? error.message : 'Could not complete the request.';
      if (emit) { emit('error', { error: message }); res.end(); }
      else if (!res.headersSent) json(res, error instanceof InputError ? error.status : 500, { error: message });
      else res.end();
    } finally { stop?.(); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error('PORT must be an integer from 1 to 65535.'); process.exitCode = 1; }
  else createApp().on('error', error => { console.error(`Could not start PatchPulse (${error.code || 'server error'}).`); process.exitCode = 1; })
    .listen(port, '127.0.0.1', () => console.log(`PatchPulse cockpit: http://127.0.0.1:${port}`));
}
