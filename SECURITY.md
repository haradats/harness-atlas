# Security Policy

## Threat model

`harness-atlas` is a **local-first** tool. It reads AI coding harness histories that already exist on the machine and, by default, serves a Web UI on loopback only (`127.0.0.1`). It is not a multi-user or internet-facing service.

Assumptions:

- The operator is the same user who owns the harness data.
- Other local processes and websites must not be able to read those histories or trigger cleanup/export writes.
- DNS rebinding, cross-origin POSTs, and accidental non-loopback binds are in scope.

## Defaults

- **Read-only by default.** Cleanup execution stays disabled unless the process is started with `--allow-cleanup` (or `[c]` in the interactive `hatlas` prompt). Files still move to the OS Recycle Bin / Trash, never via permanent delete.
- **Loopback bind by default.** `--host` accepts `localhost`, `127.0.0.1`, and `::1`. Binding elsewhere requires `--allow-non-loopback`.
- **Host header checks.** Loopback servers reject requests whose `Host` is not a loopback name, which blocks DNS rebinding.
- **CSRF protections on writes.** `POST` API routes require `Content-Type: application/json`, a per-run CSRF token, and same-origin `Origin` / `Sec-Fetch-Site` when those headers are present.
- **Cleanup guardrails.** Paths must stay inside known harness roots after `realpath` resolution. Directories that contain credentials, config files, or SQLite databases are refused.
- **Secrets stay closed.** Files such as `.credentials.json`, `auth.json`, and `.env` are not opened.

`--allow-non-loopback` exposes unauthenticated local history APIs to the bound network. Use it only on a trusted network, and prefer an SSH tunnel or reverse proxy with authentication.

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories for [haradats/harness-atlas](https://github.com/haradats/harness-atlas/security/advisories/new). Do not open a public issue for unfixed vulnerabilities.

Include the affected version, reproduction steps, and impact. You should receive an acknowledgement after the report is reviewed.
