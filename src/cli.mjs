#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { analyze } from './analyzer.mjs';
import { loadGit, loadSource } from './diff.mjs';
import { render } from './exporters.mjs';

const usage = `PatchPulse — parallel PR review
Usage: patchpulse <github-pr> | --git [staged|unstaged|ref] | --sample <defi|auth|percolator> | --preset percolator
Options: --format md|json|sarif  --model <slug>  --out <file>  --offline  --help
Use --sample percolator for the bundled snapshot, --preset percolator for the live PR.`;
function args(argv) {
  let input, model, out, format = 'md', offline = false;
  const choose = value => { if (input) throw new Error('Select exactly one diff source.'); input = value; };
  const argument = i => { if (!argv[i] || argv[i].startsWith('--')) throw new Error(`Missing value for ${argv[i - 1]}.`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') return { help: true };
    if (flag === '--offline') offline = true;
    else if (flag === '--format') format = argument(++i);
    else if (flag === '--model') model = argument(++i);
    else if (flag === '--out') out = argument(++i);
    else if (flag === '--git') choose({ git: argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : 'unstaged' });
    else if (flag === '--sample' || flag === '--preset') choose({ sample: argument(++i), live: flag === '--preset' });
    else if (flag.startsWith('-')) throw new Error('Unknown flag. See --help.');
    else choose({ pr: flag });
  }
  if (!['md', 'json', 'sarif'].includes(format)) throw new Error('Choose md, json, or sarif.');
  return { input, model, out, format, offline, help: !input };
}

const color = (s, code) => process.stderr.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s;
const unit = (value, units) => Number.isFinite(value) ? `${value}${units}` : '—';
try {
  const config = args(process.argv.slice(2));
  if (config.help) console.log(usage);
  else {
    const source = config.input.git ? await loadGit(config.input.git) : await loadSource({ ...config.input, offline: config.offline });
    console.error(color('PATCHPULSE / PARALLEL REVIEW', 96));
    const report = await analyze(source, { model: config.model, offline: config.offline, onProgress(type, event) {
      if (type === 'pass-finish') {
        const first = event.calls.map(call => call.ttftMs).filter(Number.isFinite).sort((a, b) => a - b)[0];
        const rate = event.calls.length === 1 ? event.calls[0].tokensPerSecond : null;
        console.error(`${color(event.name.padEnd(14), 96)} ${color(event.status.padEnd(8), event.status === 'done' ? 92 : 93)} ${event.findings.length} findings / ${event.tests.length} tests · ${unit(event.latencyMs, ' ms')} · TTFT ${unit(first, ' ms')} · ${unit(rate, ' tok/s')}`);
      }
    } });
    const t = report.telemetry;
    console.error(`${unit(t.wallMs, ' ms wall')} · ${unit(t.tokensPerSecond, ' tok/s aggregate')} · ${Number.isFinite(t.estimatedCost) ? `$${t.estimatedCost.toFixed(5)}` : 'cost unavailable'}${t.complete ? '' : ' · incomplete/offline'}`);
    if (t.parallelSpeedup !== null) console.error(`Parallel speedup ${t.parallelSpeedup}× vs summed call time · frontier reference ${unit(Math.round(t.frontierMs ?? NaN), ' ms')} / ${Number.isFinite(t.frontierCost) ? `$${t.frontierCost.toFixed(5)}` : 'cost unavailable'}`);
    const output = render(report, config.format);
    if (config.out) await writeFile(config.out, output, { encoding: 'utf8', flag: 'w' });
    else process.stdout.write(output);
    if (report.passes.some(pass => pass.status === 'failed' || pass.status === 'partial')) process.exitCode = 2;
  }
} catch (error) {
  console.error(color(error.name === 'InputError' || !error.code ? error.message : 'Unable to write the requested output.', 91));
  process.exitCode = 1;
}
