# harness-atlas

[![CI](https://github.com/haradats/harness-atlas/actions/workflows/ci.yml/badge.svg)](https://github.com/haradats/harness-atlas/actions/workflows/ci.yml)

A local-first Web UI and CLI to browse, cross-search, project-link, audit disk usage, inspect retention policies, and **safely clean up** (opt-in, OS Recycle Bin only) AI coding harness histories on your PC.

- **Supported harnesses**: Claude Code, Codex CLI, Antigravity (Desktop & CLI), Gemini CLI, Cursor, Hermes
- **Zero native C++ addons**: Powered by Node.js v22 built-in `node:sqlite` + SQLite FTS5 (`trigram` + short-word fallback for Japanese/CJK)
- **Read-Only by default**: The Web UI starts in Read-Only mode unless you explicitly opt in to cleanup (`[c]` in `hatlas` or `--allow-cleanup` in `hatlas serve`).
- **Loopback-only**: Binds to `127.0.0.1:4321` by default. Non-loopback `--host` values are rejected unless you pass `--allow-non-loopback`.
- **Bilingual UI**: English default with one-click `EN / JA` toggle.

## Preview

Read-Only Web UI on `127.0.0.1`, using a synthetic home (sample projects only).

![Sessions view in Read-Only mode, listing sample chats from Claude Code, Codex, Cursor, Gemini CLI, Antigravity, and Hermes](docs/screenshots/sessions.png)

![Disk Usage view summarizing storage, reclaimable cache, and retention for the same sample home](docs/screenshots/disk-usage.png)

## Quick Start

Requires Node.js 22.5.0 or newer.

```bash
npm install
npm run build

# Show per-harness storage/reclaimable summary, then choose:
#   [r] Read-Only Web UI / [c] Enable Recycle Bin cleanup / [N] Cancel
node dist/cli/index.js

# Or launch the Web UI directly:
npm start                 # Read-Only mode (default)
npm run start:cleanup     # Opt-in OS Recycle Bin cleanup enabled
```

To try the UI against a fixture home instead of your real harness directories:

```bash
HARNESS_ATLAS_HOME=/path/to/fixture-home node dist/cli/index.js serve --open
```

## CLI Usage

```bash
hatlas                                # Default: per-harness overview + [r/c/N] launch prompt
hatlas overview [--refresh] [--no-prompt] [--json]
hatlas serve [--port 4321] [--host 127.0.0.1] [--allow-non-loopback] [--open] [--allow-cleanup]
hatlas status [--json]
hatlas index [--force] [--json]
hatlas projects [--sort updated|size|sessions|name]
hatlas list [--harness <id>] [--project <text>] [--expiring] [--sort updated|created|size|messages|expires]
hatlas search <query> [--harness <id>] [--role user|assistant] [--compact --json]
hatlas show <sessionId> [--thinking] [--tools] [--compact --json]
hatlas retention [--json]             # Live retention & auto-prune policies (Claude, Gemini CLI, etc.)
hatlas disk [--cached] [--harness <id>] [--top 15] [--json]
hatlas export <sessionId> [--out <dir>] [--no-thinking] [--no-tools]
hatlas clean [--tier reclaimable|reviewable|all] [--execute] [--export-first] [--json]
```

## Architecture

Both the Hono HTTP API (`src/server/app.ts`) and CLI (`src/cli/main.ts`) are thin adapters over `AtlasService` (`src/core/service.ts`), which orchestrates:

- `src/adapters/*` — 6 read-only harness parsers, disk rules, and live retention policy readers
- `src/core/index-db.ts` — local SQLite cache, FTS5 `trigram` + substring hybrid search, cleanup/export history
- `src/core/disk-scanner.ts` — bounded-concurrency read-only disk usage auditor with `runtime` / `snapshots` separation
- `src/core/cleanup-guard.ts` & `src/core/cleanup.ts` — strict blocklist guardrails, Dry-Run planner, safe executor
- `src/core/trash.ts` — cross-platform OS Recycle Bin / Trash mover with per-file fallback for locked directories
- `src/core/exporter.ts` — Markdown export with YAML frontmatter

## Safety & Disclaimer

- **Unofficial community tool**: `harness-atlas` is an independent open-source project and is **not affiliated with, endorsed by, or sponsored by** Anthropic, OpenAI, Google, Cursor, or Hermes. All product names and trademarks belong to their respective owners.
- **Read-Only by default**: External SQLite databases are opened with `{ readOnly: true }`, credential/secret files (`auth.json`, `.credentials.json`, `.env`, etc.) are never opened, and cleanup execution (`POST /api/cleanup/execute`) returns `403` unless explicitly enabled with `--allow-cleanup`.
- **Local request guards**: Loopback servers reject non-loopback `Host` headers, and mutating POST APIs require JSON, a per-run CSRF token, and same-origin browser checks. See [SECURITY.md](./SECURITY.md).
- **Use at your own risk**: Even though cleanup uses Dry-Run previews, backend path guardrails (blocking credentials, configs, active SQLite DBs, runtime binaries, and Codex rollouts), optional Markdown export, and OS Recycle Bin moves instead of permanent deletion, **this software is provided "AS IS" without warranty of any kind** under the MIT License.
- **Best practices before cleanup**:
  - Close running AI harnesses first to avoid file locks or inconsistent state.
  - Export or back up any important conversations before moving items to the Recycle Bin.
  - Harness storage layouts and auto-prune retention policies may change across updates; always verify the Dry-Run paths before confirming.

## Development

```bash
npm run typecheck
npm test
npm run build
```

## License

[MIT](./LICENSE) © 2026 haradats
