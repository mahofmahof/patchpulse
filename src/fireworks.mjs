import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const models = [
  { id: 'deepseek-v4p1-flash-1214-ultrafast', name: 'DeepSeek V4.1 Flash · Ultra-Fast' },
  { id: 'kimi-k3p1-pro-ultrafast', name: 'Kimi K3.1 Pro · Ultra-Fast' },
  { id: 'glm-fast-latest', name: 'GLM · Fast' },
];
export const DEFAULT_MODEL = models[0].id;
const exec = promisify(execFile);
let nexusCache;
const cleanKey = value => typeof value === 'string' && /^[\x21-\x7E]{1,4096}$/.test(value.trim()) ? value.trim() : null;

export async function resolveKey(explicit) {
  const byok = cleanKey(explicit);
  if (byok) return { key: byok, source: 'byok' };
  const env = cleanKey(process.env.FIREWORKS_API_KEY);
  if (env) return { key: env, source: 'environment' };
  const now = Date.now();
  if (!nexusCache || now > nexusCache.expires) {
    const promise = (async () => {
      const paths = [...new Set(['nexus', join(homedir(), '.local', 'bin', 'nexus'), ...(process.platform === 'linux' ? ['/root/.local/bin/nexus'] : [])])];
      for (const path of paths) {
        try {
          const { stdout } = await exec(path, ['key', 'export'], { timeout: 1800, maxBuffer: 8192, windowsHide: true });
          const key = cleanKey(stdout);
          if (key) return { key, source: 'nexus' };
        } catch { /* Never log subprocess output or arguments. */ }
      }
      return { key: null, source: 'offline' };
    })();
    nexusCache = { expires: now + 30_000, promise };
  }
  return nexusCache.promise;
}

export function validModel(id) {
  return typeof id === 'string' && id.length <= 180 && /^(?:[\w.-]+|accounts\/[\w.-]+\/(?:models|routers|deployments)\/[\w.-]+)$/.test(id);
}

export class ReviewError extends Error {}
const endpoint = 'https://api.fireworks.ai/inference/v1/chat/completions';
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const round = v => Math.round(v * 10) / 10;
export function telemetry({ elapsed, first = null, last = null, firstVisible = null, usage = {}, model = null }) {
  const tokens = number(usage.completion_tokens);
  const reasoningTokens = number(usage.completion_tokens_details?.reasoning_tokens);
  const estimatedCost = number(usage.cost);
  const generation = first !== null && last !== null && last > first ? last - first : null;
  return { model, latencyMs: round(elapsed), ttftMs: first === null ? null : round(first), firstVisibleMs: firstVisible === null ? null : round(firstVisible),
    outputTokens: tokens, reasoningTokens, inputTokens: number(usage.prompt_tokens),
    tokensPerSecond: generation !== null && tokens > 1 ? round((tokens - 1) * 1000 / generation) : null,
    estimatedCost, frontierCost: tokens === null ? null : tokens * 15 / 1_000_000, frontierMs: tokens === null ? null : tokens / 60 * 1000 };
}

async function* sseData(body) {
  const decoder = new TextDecoder();
  let buffer = '', data = [], bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > 4_000_000) throw new ReviewError('Fireworks stream exceeded the response limit.');
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (!line && data.length) { yield data.join('\n'); data = []; }
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  buffer += decoder.decode();
  if (buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart());
  if (data.length) yield data.join('\n');
}

export async function streamReview({ key, model, messages, onToken, signal, timeoutMs = 35_000, fetchImpl = fetch }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const started = performance.now();
  let first = null, last = null, firstVisible = null, usage, actualModel, content = '', stop = null, done = false;
  const metrics = () => telemetry({ elapsed: performance.now() - started, first, last, firstVisible, usage, model: actualModel });
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, temperature: 0, max_tokens: 4400,
        ...(model === DEFAULT_MODEL ? { reasoning_effort: messages.at(-1)?.content.length > 12_000 ? 'none' : 'low', response_format: { type: 'json_object' } } : {}) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new ReviewError('Fireworks rate limit reached. Retry shortly or select another model.');
      if ([401, 403].includes(response.status)) throw new ReviewError('Fireworks rejected the credential or model access.');
      throw new ReviewError(`Fireworks returned HTTP ${response.status}. Check model availability.`);
    }
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      await response.body?.cancel();
      throw new ReviewError('Fireworks did not return a token stream.');
    }
    for await (const event of sseData(response.body)) {
      if (event.trim() === '[DONE]') { done = true; break; }
      let payload;
      try { payload = JSON.parse(event); } catch { continue; }
      if (payload.error) throw new ReviewError('Fireworks interrupted the token stream.');
      if (validModel(payload.model)) actualModel = payload.model;
      if (payload.usage) usage = payload.usage;
      const choice = payload.choices?.[0];
      if (choice?.finish_reason) stop = choice.finish_reason;
      const delta = choice?.delta;
      const visible = typeof delta?.content === 'string' ? delta.content : '';
      const reasoning = delta?.reasoning_content || delta?.reasoning;
      if (visible || (typeof reasoning === 'string' && reasoning)) {
        last = performance.now() - started;
        if (first === null) { first = last; onToken?.(round(first)); }
        if (visible && firstVisible === null) firstVisible = last;
        content += visible;
      }
    }
    if (!done && !stop) throw new ReviewError('Fireworks closed the stream before completion.');
    return { content, stop, telemetry: metrics() };
  } catch (error) {
    const result = error instanceof ReviewError ? error : new ReviewError(signal?.aborted ? 'Review cancelled.' : timeout.aborted ? 'Fireworks request timed out.' : 'Could not reach Fireworks.');
    result.telemetry = metrics();
    throw result;
  }
}

// Extract the first complete JSON object, keeping string escapes intact. Never eval or
// infer missing fields from a truncated model response.
function stripTrailingCommas(json) {
  let quoted = false;
  return json.replace(/"|\\.|,(?=\s*[}\]])/gs, token => {
    if (token === '"') quoted = !quoted;
    else if (token === ',' && !quoted) return '';
    // Escaped characters are matched together, so an escaped quote never toggles state.
    return token;
  });
}

export function parseReviewJSON(text) {
  if (typeof text !== 'string') return null;
  let start = -1, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (start < 0) { if (ch === '{') { start = i; depth = 1; } continue; }
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        const candidate = text.slice(start, i + 1);
        let obj;
        try { obj = JSON.parse(candidate); } catch { obj = JSON.parse(stripTrailingCommas(candidate)); }
        if (Array.isArray(obj.findings) || Array.isArray(obj.tests) || typeof obj.summary === 'string') return obj;
      } catch { /* Try the next complete object. */ }
      start = -1;
    }
  }
  return null;
}
