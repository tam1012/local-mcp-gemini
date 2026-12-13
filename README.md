# local-mcp-gemini

[Tiếng Việt](README-VI.md) · **English**

A fast, clean-room **Model Context Protocol (MCP)** server written in TypeScript/Node.js for connecting web AI platforms (**Gemini Web & mobile app**, **Claude.ai**, **ChatGPT**, **Perplexity**) and local AI clients to your personal machine within strict allowed folders.

---

## Why it is fast

- **Native Ripgrep search (`@vscode/ripgrep`):** Multi-threaded Rust search for `find_files` and `grep`, automatically skipping `node_modules`, `.git`, `dist`, `target`, `build`, and enforcing denied-path filtering on every result.
- **Antivirus-safe persistent PowerShell pool (Windows):** Keeps a clean `powershell.exe -NoLogo -NoProfile -Command -` REPL warm (no `-EncodedCommand`, no nested base64 decode — avoids AV false positives like Kaspersky) cutting PowerShell command latency from ~330 ms to ~30 ms.
- **Zero-Express stateless `node:http` transport:** Constant-time auth (`timingSafeEqual`) before body parsing, stateless Streamable HTTP + compact JSON responses by default (`MCP_STATELESS=true`, immune to `404` session drops across server restarts and parallel cloud workers), and automatic `gzip` compression.
- **Batched & 1-shot tools to cut round-trips:** `project_overview` returns a 2-level tree, key doc previews (`AGENTS.md`/`README`/`package.json`), Git status/log, and matching agent memories in a single call; `read_files` reads up to 20 files in parallel; `edit_file` applies multiple exact edits atomically.
- **Read-only Git inspection (`git_inspect`):** Inspect `status`, `diff`, `log`, `branch`, and `show` (`readOnlyHint: true`) without triggering destructive shell confirmations, while excluding `.env` files from diffs.
- **Automatic pre-edit/pre-delete backups (`undo_edit`):** Automatically snapshots regular files (rolling 50-entry history outside your project repos, up to 5 MB/file) before `write_file`, `edit_file`, or `delete` so mistakes can be reverted in one call.
- **Optional native cross-agent memory reader (`agent_memory`):** Pure async Node.js read-only lookup across local AI coding agent notes (Antigravity, Claude Code, ZCode, Codex, DSH) with automatic secret redaction and 2FA file quarantine (~30–70 ms vs ~1.4–2.0 s via external shell scripts).

### Measured Windows Benchmarks (15+ real project directories)

| Operation | Typical JS MCP Server (cold PS + JS walk) | `local-mcp-gemini` | Speedup |
|---|---:|---:|---:|
| `find_files` (`*.md`) | 652 ms | **79 ms** | **8.2x** |
| `grep` (workspace search) | 6,624 ms | **748 ms** | **8.9x** |
| `run_command` (PowerShell) | 331 ms | **31 ms** | **10.7x** |
| `agent_memory` (`Map`) | 1,378 ms | **28 ms** | **48.5x** |
| `agent_memory` (`Search`) | 1,957 ms | **72 ms** | **27.2x** |

---

## Quick Start

Requires **Node.js >= 20.12**.

```bash
git clone https://github.com/tam1012/local-mcp-gemini.git
cd local-mcp-gemini
npm install
npm run build
node scripts/setup.mjs
```

### Windows One-Click Helpers

| Script | Action |
|---|---|
| `start.cmd` | Start background HTTP server + enable Tailscale Funnel |
| `stop.cmd` | Stop server + disable Tailscale Funnel |
| `copy-gemini-url.cmd` | Copy full `https://<host>/mcp?key=<key>` to clipboard without printing the key |
| `enable-autostart.cmd` | Register Windows Task Scheduler logon task (15s delay, hidden window, desktop session) |
| `disable-autostart.cmd` | Remove Windows logon auto-start task |

---

## Connecting to Gemini Web (`gemini.google.com`)

1. Start the server and tunnel (`start.cmd` with [Tailscale](https://tailscale.com) Funnel, or `cloudflared tunnel --url http://127.0.0.1:8123`).
2. Run `copy-gemini-url.cmd` to copy `https://<public-host>/mcp?key=<MCP_URL_API_KEY>`.
3. Open **https://gemini.google.com** → **Settings** → **Connected Apps / Connectors** → **Add Custom MCP** → paste the URL and save.
4. Mention `@<your-app-name>` in any Gemini Web or mobile chat.

Also works with **Claude.ai** (Custom Connectors), **ChatGPT** (Developer Mode Apps), **Perplexity**, and local `stdio` clients (`node dist/cli.js --stdio /path/to/workspace`).

---

## Security

- Strict `PathGuard` sandbox with symlink/junction and dangling-link escape checks.
- **Global secret-file blocking (`MCP_BLOCK_SECRET_FILES=true`):** automatically blocks reading, grepping, and git-diffing `.env`, `.env.*`, `*.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, and SSH private keys across all subdirectories (safe templates like `.env.example` remain readable).
- Explicit `MCP_DENY_PATHS` blocking `.env`, SSH/cloud credentials, browser profiles, and agent config dirs.
- `get_env_var` always blocks sensitive variable names (`MCP_*`, `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*AUTH*`, etc.).
- Constant-time Bearer (`Authorization: Bearer`) and URL key (`?key=`) authentication checked before reading request bodies.
- When exposing over a public tunnel, keep `MCP_HOST=127.0.0.1`, treat the URL with `?key=` like a password, and set `MCP_ENABLE_SHELL=false` if shell execution is not needed.

---

## Testing

```bash
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
