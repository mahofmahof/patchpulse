import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sampleSource } from './samples.mjs';

export const MAX_INPUT = 2 * 1024 * 1024;
const exec = promisify(execFile);
const prPath = /^\/(?:repos\/[\w.-]+\/[\w.-]+|repositories\/\d+)\/pulls\/[1-9]\d*$/;
export class InputError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function parsePR(value) {
  if (typeof value !== 'string') throw new InputError('Enter a GitHub pull request URL or owner/repo#123.');
  const match = /^(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#][^\s]*)?|([\w.-]+)\/([\w.-]+)#([1-9]\d*))$/i.exec(value.trim());
  const [owner, repo, number] = match ? (match[1] ? match.slice(1, 4) : match.slice(4, 7)) : [];
  if (!owner || [owner, repo].some(part => part === '.' || part === '..') || !Number.isSafeInteger(Number(number))) {
    throw new InputError('Enter a GitHub pull request URL or owner/repo#123.');
  }
  return { owner, repo, number: Number(number), url: `https://github.com/${owner}/${repo}/pull/${number}` };
}

export async function boundedText(body, limit = MAX_INPUT) {
  if (!body) return '';
  const decoder = new TextDecoder();
  let text = '', count = 0;
  for await (const bytes of body) {
    count += bytes.byteLength;
    if (count > limit) throw new InputError('Input exceeds the 2 MiB limit.', 413);
    text += decoder.decode(bytes, { stream: true });
  }
  return text + decoder.decode();
}

async function githubRequest(url, accept, fetchImpl, signal) {
  for (let hops = 0; hops < 4; hops++) {
    const endpoint = new URL(url);
    if (endpoint.origin !== 'https://api.github.com' || endpoint.username || endpoint.password || !prPath.test(endpoint.pathname)) break;
    const headers = { Accept: accept, 'User-Agent': 'PatchPulse/1.0', 'X-GitHub-Api-Version': '2022-11-28' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const response = await fetchImpl(endpoint, { headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) break;
      url = new URL(location, endpoint);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) throw new InputError('GitHub rate limit reached. Try a local preset or supply GITHUB_TOKEN.', 429);
      if (response.status === 404) throw new InputError('GitHub PR not found or not accessible.', 404);
      throw new InputError(`GitHub returned HTTP ${response.status}.`, 502);
    }
    return boundedText(response.body);
  }
  throw new InputError('GitHub returned an unsupported PR redirect.', 502);
}

export async function loadPR(value, { fetchImpl = fetch, signal } = {}) {
  const pr = parsePR(value);
  const api = `https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`;
  const timeout = AbortSignal.timeout(15_000);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const meta = JSON.parse(await githubRequest(api, 'application/vnd.github+json', fetchImpl, signal));
    const diff = await githubRequest(api, 'application/vnd.github.v3.diff', fetchImpl, signal);
    if (diff.trimStart().startsWith('{')) throw new InputError('GitHub returned metadata instead of a unified diff.', 502);
    return { kind: 'github', url: pr.url, title: typeof meta.title === 'string' ? meta.title : '', head: meta.head?.sha, diff };
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError(signal.aborted ? 'GitHub request cancelled or timed out.' : 'Could not load this GitHub PR.', signal.aborted ? 504 : 502);
  }
}

export async function loadGit(ref, cwd = process.cwd()) {
  const args = ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
  if (ref === 'staged') args.push('--cached');
  else if (ref && ref !== 'unstaged') {
    if (!/^[\w@][\w./~^@-]*$/.test(ref)) throw new InputError('Use a git ref/range, staged, or unstaged.');
    args.push(ref);
  }
  try {
    const { stdout } = await exec('git', [...args, '--'], { cwd, maxBuffer: MAX_INPUT, timeout: 12_000, windowsHide: true });
    return { kind: 'git', title: ref || 'unstaged', diff: stdout };
  } catch (error) {
    throw new InputError(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Git diff exceeds the 2 MiB limit.' : 'git diff failed. Check the repository and ref.');
  }
}

export async function loadSource(input, options) {
  if (!input || typeof input !== 'object') throw new InputError('Provide a PR, diff or preset.');
  if (typeof input.diff === 'string') return { kind: 'raw', title: 'Pasted unified diff', diff: input.diff };
  if (typeof input.pr === 'string') return loadPR(input.pr, options);
  if (typeof input.sample === 'string') {
    let source;
    try { source = sampleSource(input.sample); } catch (error) { throw new InputError(error.message); }
    if (source.url && input.live !== false && input.offline !== true) {
      try { return { ...(await loadPR(source.url, options)), id: source.id }; }
      catch (err) { if (options?.signal?.aborted) throw err; return { ...source, warning: `Live PR unavailable (${err.message}) Using bundled snapshot.` }; }
    }
    return source;
  }
  throw new InputError('Provide a PR, diff or preset.');
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const lockfile = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|Cargo\.lock|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Gemfile\.lock)$/i;
const minified = /(?:\.min\.(?:[cm]?js|css)|\.bundle\.[cm]?js|\.map)$/i;
const unquote = value => {
  if (!/^".*"$/.test(value)) return value;
  const out = [];
  for (const token of value.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) || []) {
    if (/^\\[0-7]{3}$/.test(token)) out.push(Buffer.from([parseInt(token.slice(1), 8)]));
    else out.push(Buffer.from(token.startsWith('\\') ? ({ '\\t': '\t', '\\n': '\n', '\\r': '\r' }[token] || token.slice(1)) : token));
  }
  return Buffer.concat(out).toString();
};
const pathOf = marker => unquote(marker.split('\t')[0]).replace(/^[ab]\//, '');
function parseBlocks(text) {
  const files = [];
  let file, hunk;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const standalone = line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ') && (!file || (hunk && !hunk.oldLeft && !hunk.newLeft));
    if (line.startsWith('diff --git ') || standalone) {
      file = { header: [], hunks: [], path: '', original: '', binary: false };
      files.push(file);
      hunk = null;
    }
    if (!file) continue;
    const match = hunkHeader.exec(line);
    if (match && file.path) {
      hunk = { header: line, start: +match[3], oldLeft: +(match[2] ?? 1), newLeft: +(match[4] ?? 1), lines: [] };
      file.hunks.push(hunk);
    } else if (hunk) {
      if (line.startsWith('\\ ') || ((hunk.oldLeft || hunk.newLeft) && /^[ +\-]/.test(line))) {
        hunk.lines.push(line);
        if (/^[ -]/.test(line)) hunk.oldLeft--;
        if (/^[ +]/.test(line)) hunk.newLeft--;
      }
    } else {
      if (line.startsWith('--- ')) file.original = pathOf(line.slice(4));
      if (line.startsWith('+++ ')) file.path = line.slice(4) === '/dev/null' ? file.original : pathOf(line.slice(4));
      if (line === 'GIT binary patch' || line.startsWith('Binary files ')) file.binary = true;
      if (file.header.length < 30) file.header.push(line);
    }
  }
  return files;
}

export function prepareDiff(text, { maxChars = 57_000, chunkChars = 20_000, maxChunks = 3 } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new InputError('Diff is empty.');
  if (Buffer.byteLength(text) > MAX_INPUT) throw new InputError('Input exceeds the 2 MiB limit.', 413);
  const chunks = [], kept = new Set(), filtered = new Set(), clipped = new Set();
  const locations = new Map();
  const files = parseBlocks(text);
  const stats = { files: files.length, reviewedFiles: 0, skippedFiles: 0, truncatedFiles: 0, skippedHunks: 0, clippedHunks: 0, reasons: { lockfile: 0, minified: 0, binary: 0, noHunks: 0 }, inputChars: text.length, reviewChars: 0, chunks: 0 };
  let total = 0, lastFile = -1;
  for (const [index, file] of files.entries()) {
    const paths = [file.path, file.original];
    const reason = file.binary ? 'binary' : paths.some(p => lockfile.test(p)) ? 'lockfile' : (paths.some(p => minified.test(p)) || (/\.(?:[cm]?js|css)$/i.test(file.path) && file.hunks.some(h => h.lines.some(line => line.length > 10_000 && /^\+\S/.test(line))))) ? 'minified' : !file.hunks.length ? 'noHunks' : null;
    if (reason) { stats.reasons[reason]++; filtered.add(index); continue; }
    for (const hunk of file.hunks) {
      let latest = chunks.at(-1);
      const fullPrefix = file.header.join('\n') + '\n' + hunk.header + '\n';
      const compact = hunk.header + '\n';
      const bodySize = hunk.lines.reduce((n, line) => n + line.length + 1, 0);
      const prefixSize = lastFile === index ? compact.length : fullPrefix.length;
      if (!latest || (latest.length + prefixSize + bodySize > chunkChars && chunks.length < maxChunks && latest.length)) latest = '';
      const prefix = latest && lastFile === index ? compact : fullPrefix;
      const budget = Math.min(chunkChars - latest.length, maxChars - total);
      if (maxChunks <= 0 || prefix.length >= budget || !hunk.lines.length || hunk.lines[0].length + prefix.length + 1 > budget) {
        clipped.add(index); stats.skippedHunks++; continue;
      }
      let unit = prefix, lineNumber = hunk.start, used = 0;
      const lines = locations.get(file.path) || new Set();
      for (const line of hunk.lines) {
        if (unit.length + line.length + 1 > budget) break;
        unit += line + '\n'; used++;
        if (/^[ +]/.test(line)) lines.add(lineNumber++);
      }
      if (used < hunk.lines.length || hunk.oldLeft !== 0 || hunk.newLeft !== 0) { clipped.add(index); stats.clippedHunks++; }
      if (latest) chunks[chunks.length - 1] += unit;
      else chunks.push(unit);
      locations.set(file.path, lines);
      kept.add(index); lastFile = index; total += unit.length;
    }
  }
  Object.assign(stats, { reviewedFiles: kept.size, skippedFiles: files.length - kept.size, truncatedFiles: clipped.size, reviewChars: total, chunks: chunks.length });
  return { chunks, stats, locations };
}
