const safe = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[@&<>]/g, c => ({ '@': '&#64;', '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/[\\`*_{}[\]()!#|]/g, '\\$&');
const money = x => Number.isFinite(x) ? `$${x.toFixed(5)}` : '—';
const metric = (n, suffix) => Number.isFinite(n) ? `${n}${suffix}` : '—';
function fence(code, language = '') {
  const marker = '`'.repeat(Math.max(3, ...String(code).match(/`+/g)?.map(s => s.length + 1) || []));
  return `${marker}${String(language).replace(/[^\w+-]/g, '')}\n${code}\n${marker}`;
}

export function toMarkdown(report) {
  const t = report.telemetry;
  const lines = ['## PatchPulse review', '', `**Source:** ${safe(report.source.title)} · **Model:** ${safe(report.model)} · **Mode:** ${safe(report.keySource)}`, '',
    `**Coverage:** ${report.stats.reviewedFiles}/${report.stats.files} files · ${report.stats.skippedFiles} skipped · ${report.stats.truncatedFiles} truncated · ${report.stats.chunks} chunks`, '',
    `**Telemetry${t.complete ? '' : ' (incomplete review)'}:** ${metric(t.wallMs, ' ms wall')} · ${metric(t.fastestTTFT, ' ms fastest TTFT')} · ${metric(t.tokensPerSecond, ' tok/s')} · ${money(t.estimatedCost)} Fireworks vs ${money(t.frontierCost)} reference output cost`, ''];
  if (report.source.warning) lines.push(`> ${safe(report.source.warning)}`, '');
  for (const pass of report.passes) {
    lines.push(`### ${safe(pass.name)}`, '', `Status: **${safe(pass.status)}**. ${safe(pass.summary)}`, '');
    for (const warning of pass.warnings) lines.push(`> ${safe(warning)}`, '');
    for (const f of pass.findings) {
      lines.push(`- **${safe(f.severity)} · ${safe(f.title)}** — ${safe(`${f.file}:${f.line}`)}`, `  ${safe(f.description)}`);
      if (f.fix) {
        if (f.fix.includes('\n')) lines.push('', '  **Suggested fix:**', '', fence(f.fix, 'diff').split('\n').map(s => `  ${s}`).join('\n'), '');
        else lines.push('', `  **Suggested fix:** ${safe(f.fix)}`, '');
      }
    }
    for (const test of pass.tests) {
      lines.push(`**${safe(test.title)}** — ${safe(`${test.file}:${test.line}`)}`, '', safe(test.description), '');
      if (test.code) lines.push(`Test file: ${safe(test.testFile)}`, '', fence(test.code, test.language), '');
      if (test.run) lines.push(`Suggested command: ${safe(test.run)}`, '');
    }
    if (!pass.findings.length && !pass.tests.length) lines.push('No verified items reported.', '');
  }
  lines.push('_Diff-only suggestions. Verify findings and run tests locally before merging._', '');
  return lines.join('\n');
}

export function toSarif(report) {
  const level = { CRITICAL: 'error', HIGH: 'error', MEDIUM: 'warning', LOW: 'note' };
  const active = report.passes.filter(pass => pass.id !== 'tests');
  const rule = (pass, finding) => `patchpulse/${pass.id}/${String(finding.severity).toLowerCase()}`;
  const rules = new Map();
  const results = active.flatMap(pass => pass.findings.map(f => {
    const ruleId = rule(pass, f);
    rules.set(ruleId, { id: ruleId, shortDescription: { text: `${pass.name}: ${f.severity}` } });
    // Encode every dot-only path segment, as well as separators with URI meaning.
    const uri = f.file.split('/').map(part => /^\.{1,2}$/.test(part) ? part.replaceAll('.', '%2E') : encodeURIComponent(part)).join('/').replace(/^\//, '%2F');
    return { ruleId, level: level[f.severity] || 'note', message: { text: `${f.title}: ${f.description}${f.fix ? ` Fix: ${f.fix}` : ''}` },
      locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: f.line } } }], properties: { severity: f.severity, reviewStatus: pass.status } };
  }));
  return { version: '2.1.0', $schema: 'https://schemastore.azurewebsites.net/schemas/json/sarif-2.1.0-rtm.5.json', runs: [{ tool: { driver: { name: 'PatchPulse', version: '1.0.0', rules: [...rules.values()] } }, results }] };
}

export function render(report, format) {
  if (format === 'md') return toMarkdown(report);
  if (format === 'json' || format === 'sarif') return JSON.stringify(format === 'sarif' ? toSarif(report) : report, null, 2) + '\n';
  throw new Error('Unknown format. Choose md, json, or sarif.');
}
