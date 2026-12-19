# PatchPulse

**Parallel PR security, invariant, and missing-test review** · Fireworks Ultra-Fast Buildathon · Indie Track

PatchPulse takes a GitHub pull request, a local Git diff, or a pasted patch and streams three independent defensive reviews in parallel. It reports exact new-side `file:line` locations, suggests fixes and test coverage, and exports Markdown, JSON, and SARIF. It runs on Node.js 22 with zero npm dependencies.

## Quickstart

From this directory, run the first command in one terminal and the other two in another. No `npm install` needed.

```sh
npm start
node src/cli.mjs --sample defi
npm test
```

Open **http://127.0.0.1:4173** for the cockpit. Set `PORT` to change the port. The UI offers a live Percolator PR, a Solidity vault fixture, and a Node.js report authorization/egress fixture. The last two are original, realistic examples; the Percolator preset uses a real public PR with a bundled fallback. Check **Offline preview** or pass `--offline` to see curated sample output without a Fireworks connection. Offline previews show no model telemetry.

### CLI

```sh
npm run demo
node src/cli.mjs 'owner/repo#123' --format md
node src/cli.mjs --git staged --format sarif --out review.sarif
node src/cli.mjs --git HEAD~1..HEAD --format json
node src/cli.mjs --sample auth --offline
```

`--git` without a ref reviews unstaged tracked changes. Use `--sample percolator` for the bundled snapshot, or `--preset percolator` for a live fetch with snapshot fallback. Use `--model <slug>`, `--format md|json|sarif`, and `--out <file>` to configure the review. Reports go to stdout by default; telemetry and status go to stderr. Exit codes: `0` for completed processing (including labelled offline or filtered reviews), `1` for input/setup errors, `2` if a live review pass failed or was partial.

## Architecture

```mermaid
flowchart LR
    A[GitHub PR / Git / pasted diff / preset] --> B[Filter and chunk unified diff]
    B --> S[Security and trust boundaries]
    B --> I[Invariants and edge cases]
    B --> T[Missing tests]
    S --> F[Fireworks streamed completions]
    I --> F
    T --> F
    F --> N[Validate JSON and line locations]
    N --> O[CLI / SSE cockpit / Markdown / SARIF]
```

`Promise.all` starts the three passes concurrently. Within a pass, chunks run in order. The filter excludes lockfiles, binaries, minified bundles, and files without text hunks. It budgets at most 57,000 reviewed characters across up to three chunks, preserves file headers and `@@` markers, clips oversized hunks at line boundaries, and reports what it excluded. Input is capped at 2 MiB. Incomplete JSON does not become a fabricated finding; already completed passes remain available.

### Fireworks configuration

Streaming endpoint: `https://api.fireworks.ai/inference/v1/chat/completions` with `stream: true`, `stream_options.include_usage: true`, temperature `0`, and up to `4400` completion tokens per chunk/pass. Each request times out after 35 seconds. The default model uses JSON mode and low reasoning effort. For prompt chunks above 12,000 characters it disables extended reasoning to leave room for a complete structured answer. These catalog IDs returned HTTP 200 with a streamed completion using a Nexus-exported credential:

| Alias | Role |
| --- | --- |
| `deepseek-v4p1-flash-1214-ultrafast` | Default · measured below |
| `kimi-k3p1-pro-ultrafast` | Alternate Ultra-Fast model |
| `glm-fast-latest` | Fast model alias; resolved to `glm-5p3-fast` during verification |

Credential order is BYOK via `X-Fireworks-Api-Key`, `FIREWORKS_API_KEY`, then local `nexus key export`. The cockpit can accept a one-request BYOK credential. The server never returns credentials to the UI or stores them on disk. The health badge indicates a credential was found; it does not call Fireworks to confirm that the credential remains valid. Optional `GITHUB_TOKEN` increases GitHub API quota.

### Observed live benchmark

December 19, 2026 · Node.js 22.22.2 · `node src/cli.mjs --sample defi --format json` · default model · one diff chunk and three live requests. This is one observed run, not a latency guarantee.

| Metric | Observed |
| --- | ---: |
| Review wall time | 3.146 s |
| Fastest TTFT | 893 ms |
| Provider-reported completion tokens | 3,112 |
| Combined end-to-end throughput | 989.4 tok/s |
| Summed call latency / wall time | 5.976 s / 3.146 s = 1.90× |
| Fireworks cost reported in usage | $0.00483 |
| Modeled frontier output baseline | 51.87 s · $0.04668 |
| Modeled difference | 48.72 s faster · $0.04185 less |

The security and invariant passes both flagged the withdrawal share-rounding regression at `src/Vault.sol:43`. The test pass drafted a Foundry file exercising the visible `VaultLimits.maxAssets` helper, including zero supply and non-exact quotes. The generated file was inspected but not executed here because Forge is not installed.

TTFT runs from request start to the first streamed reasoning or answer delta; first visible answer timing is also exported. Completion-token counts include provider-reported reasoning. Aggregate speed divides those tokens by the review window, excluding diff download and preparation. Per-stream rates use first-to-last token timing. Cost uses `usage.cost` when available; missing numbers stay blank. The frontier baseline is sequential decoding at **60 tok/s** and **$15 per million output tokens**, with no input cost or request overhead included. No frontier-model call was made.

## Local HTTP API

| Endpoint | Behavior |
| --- | --- |
| `GET /api/health` | Credential presence/source and model aliases |
| `GET /api/samples` | Preset descriptions |
| `POST /api/analyze` | JSON body with one of `pr`, `diff`, or `sample`; optional `model`, `offline`, and `live` (for the PR preset). Request `Accept: text/event-stream` for named progress events and a final `result` event. |
| `POST /api/export` | JSON body `{ report, format }`, where format is `md`, `sarif`, or `json` |

The server binds to loopback and is intended for one local user, not deployment on an unauthenticated network. It does not execute PR code or generated tests, apply fixes, or post to GitHub. Live inference sends the filtered diff to Fireworks. Remove secrets before submitting a diff, and inspect all generated suggestions before running or publishing them.

## Limitations and sample provenance

- Findings are advisory. Diff-only context can miss cross-file, runtime, or deleted-line issues. Binary and hunkless changes are excluded. Chunking can separate related code.
- Security output describes defensive impact and remediation, without exploit procedures or reproduction payloads. Missing test suggestions may be coverage notes when the patch does not show enough setup to draft runnable code.
- GitHub and Fireworks can rate-limit or reject requests. Offline mode gives curated previews for bundled samples, not a local inference engine.
- The Percolator snapshot is from [`aeyakovenko/percolator-rattle#1`](https://github.com/aeyakovenko/percolator-rattle/pull/1), which GitHub redirects to `aeyakovenko/percolator-antt#1`. The unmodified snapshot and its upstream Apache-2.0 license are in [`samples/`](samples/).
