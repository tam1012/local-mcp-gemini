# local-mcp-gemini

[Tiếng Việt](README-VI.md) · **English**

A fast, clean-room **Model Context Protocol (MCP)** server written in TypeScript/Node.js for connecting web AI platforms (**Gemini Web & mobile app**, **Claude.ai**, **ChatGPT**, **Perplexity**) and local AI clients to your personal machine within strict allowed folders.

---

## Why it is fast

- **Native Ripgrep search (`@vscode/ripgrep`):** Multi-threaded Rust search for `find_files` and `grep`, automatically skipping `node_modules`, `.git`, `dist`, `target`, `build`, and enforcing denied-path filtering on every result.
- **Antivirus-safe pre-started PowerShell (Windows):** Keeps a clean `powershell.exe -NoLogo -NoProfile -Command -` process ready (no `-EncodedCommand`, no nested base64 decode), cutting simple one-line commands from ~235 ms to ~75 ms. Each process runs exactly one command, so commands never share state or block each other; multi-line and parallel commands use a fresh process.
- **Zero-Express stateless `node:http` transport:** Constant-time auth (`timingSafeEqual`) before body parsing, stateless Streamable HTTP + compact JSON responses by default (`MCP_STATELESS=true`, immune to `404` session drops across server restarts and parallel cloud workers), and automatic `gzip` compression.
- **Batched & 1-shot tools to cut round-trips:** `project_overview` returns a 2-level tree, key doc previews (`AGENTS.md`/`README`/`package.json`), Git status/log, and matching agent memories in a single call; `read_files` reads up to 20 files in parallel; `edit_file` applies multiple exact edits atomically.
- **Read-only Git inspection (`git_inspect`):** Inspect `status`, `diff`, `log`, `branch`, and `show` (`readOnlyHint: true`) without triggering destructive shell confirmations, while excluding `.env` files from diffs.
- **Automatic pre-edit/pre-delete backups (`undo_edit`):** Automatically snapshots files and folders (rolling 50-entry history outside your project repos, files or folders up to 50 MB each) before `write_file`, `edit_file`, `delete`, or a `copy`/`move` that overwrites, so mistakes can be reverted in one call. If a backup is impossible the change is refused unless `allow_no_backup=true`.
- **Optional native cross-agent memory reader (`agent_memory`):** Pure async Node.js read-only lookup across local AI coding agent notes (Antigravity, Claude Code, ZCode, Codex, DSH) with automatic secret redaction and 2FA file quarantine (~30–70 ms vs ~1.4–2.0 s via external shell scripts).

### What's new in `v1.1.4`

**Security hardening & reliability release following `v1.1.3` — recommended for all users.**

- **Closed `.git` bypass in `edit_file`:** `edit_file` now enforces `.git` write protection (including symlinks), matching `write_file` and `file_ops`.
- **Scrubbed MCP auth keys from child processes:** `MCP_API_KEY` and `MCP_URL_API_KEY` are removed from child environments so `run_command` and spawned tools cannot inherit server secrets.
- **Stronger sandbox & Windows path safety:** `file_ops` refuses moving or deleting a parent directory that contains an `MCP_DENY_PATHS` entry; secret-filename matching now handles Windows `::$DATA` ADS and trailing dot/space spellings; `move` falls back cleanly across drives (`EXDEV`).
- **Large Git diffs no longer fail:** `git_inspect` and `project_overview` now return truncated output with a clear note instead of failing with `COMMAND_FAILED` when diffs exceed 256 KB; SSH keys and `MCP_DENY_PATHS` are excluded while explicit `.env.example` diffs work.
- **Tighter & faster `agent_memory`:** fully redacts quoted passphrases containing spaces, catches Google/Gemini (`AIza...`), AWS (`AKIA...`), Tailscale (`tskey-...`), and Telegram bot tokens, quarantines additional `2fa`/`totp`/`recovery-codes` filenames, and skips unrelated project folders on scoped searches.
- **Search, context & ops polish:** pushes secret/denied exclusions straight to `ripgrep` (preventing blocked files from starving results), adds `grep` `files_only` mode and a 200K-char `read_file` `max_chars` guard, hardens async `gzip` callbacks (fast level 3) with proper `400`/`413` HTTP errors, auto-creates parent dirs for `screenshot(save_path)`, and adds ISO timestamps + automatic `server.log` rotation.

<details>
<summary>Previous changes in <code>v1.1.3</code></summary>

- **Security:** a request for the path `//`, sent without any key, could crash the server. File tools can no longer modify `.git` folders, which allowed running programs through `git_inspect` with the shell disabled.
- **`agent_memory` redaction** now covers `**Password:** x`, `Mật khẩu: x`, `DB_PASSWORD=x`, Markdown tables, and `?key=` URLs. Redaction is best effort: do not keep secrets in notes.
- **`run_command`** no longer hangs on multi-line blocks, programs that read stdin, or parallel calls.
- **Data safety:** parallel edits to one file no longer overwrite each other; deleted folders and overwritten copy/move destinations are backed up; non-UTF-8 files are never corrupted.
- **Windows line endings:** `edit_file` matches multi-line targets in CRLF files and keeps their line endings.
- **Also fixed:** `gzip` now applies to tool responses, `grep` accepts a single file, searches report when they were cut short, screenshots cover the full screen on scaled displays, and auto-start waits longer after logon.

</details>

### Reproducible Windows Benchmarks (`v1.1.2`)

![local-mcp-gemini v1.1.2 Windows Benchmark](assets/benchmark-en.png)

Measured on **Intel Core i3-1220P · 16 GB RAM · Windows 10 · Node.js v24.19.0** over the full **Stateless HTTP** pipeline (constant-time Auth + `PathGuard` + JSON-RPC) against a reproducible 30-package monorepo fixture (2,502 source files + `.gitignore` build caches, 15 measured runs + 3 warmup, median `p50`).

| Operation | Scope | Baseline (`p50`) | `local-mcp-gemini` (`p50`) | Speedup |
|---|---|---:|---:|---:|
| `read_files` (10 files) | 10 TS files (~100 KB total) | 145.2 ms *(10 sequential calls)* | **15.4 ms** *(1 parallel batch call)* | **9.4×** |
| `run_command` (PowerShell)\* \*\* | `Write-Output ok` | 219.6 ms *(cold PowerShell spawn)* | **31.7 ms** *(warm AV-safe REPL pool)* | **6.9×** |
| `edit_file` (5 atomic edits) | 5 edits + auto `undo_edit` backup | 75.4 ms *(5 sequential edit calls)* | **16.0 ms** *(1 atomic batch + backup)* | **4.7×** |
| `grep` (`"createPrismaClient"`) | 30 pkgs · 2,502 src + `.gitignore` caches | 275.4 ms *(pure JS walk, 16x async)* | **103.9 ms** *(Ripgrep, `.gitignore`-aware)* | **2.7×** |
| `project_overview` (1-shot) | Tree + docs + Git status & log | 177.1 ms *(5 sequential MCP calls)* | **80.0 ms** *(1 parallel 1-shot call)* | **2.2×** |

<details>
<summary>End-to-End Tool Latencies (Stateless HTTP · p50 / p95)</summary>

| Tool | Workload | Median (`p50`) | `p95` |
|---|---|---:|---:|
| `system_info` | Stateless HTTP + Auth + JSON-RPC ping | **14.8 ms** | 16.6 ms |
| `read_file` | Read single ~10 KB TypeScript file | **16.1 ms** | 19.4 ms |
| `edit_file` (×5 + undo) | 5 atomic edits + auto pre-edit backup | **16.0 ms** | 23.9 ms |
| `find_files` (ripgrep) | Glob across 30 packages (2,502 files) | **63.0 ms** | 70.0 ms |
| `git_inspect` (`status`) | Read-only Git status (no shell confirm) | **63.7 ms** | 70.6 ms |
| `git_inspect` (`log -n 10`) | Read-only last 10 commits inspection | **63.7 ms** | 70.9 ms |
| `project_overview` | 1-shot tree + docs + Git status/log | **80.0 ms** | 93.2 ms |

</details>

*\*`run_command` is benchmarked with `MCP_ENABLE_SHELL=true` (HTTP mode disables shell execution by default for safety). Over real Internet tunnels (Gemini Web / Claude.ai / ChatGPT), batched tools like `read_files`, `edit_file`, and `project_overview` save 4–9 network round-trips per turn.*

*\*\*In `v1.1.3`, `run_command` measures 73.9 ms vs 235.5 ms cold (3.2×): slower than the 31.7 ms above because every command now gets its own clean process, which is what fixes the hangs. The other results are similar or better.*

**Reproduce on your machine** (auto-generates and cleans up the temporary monorepo fixture):

```bash
npm run bench
```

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

- Strict `PathGuard` sandbox with symlink/junction and dangling-link escape checks. `.git` folders are read-only for file tools.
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
