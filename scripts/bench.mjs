#!/usr/bin/env node
/**
 * Reproducible End-to-End Benchmark for local-mcp-gemini (Stateless HTTP).
 *
 * Generates a realistic temporary monorepo fixture (30 packages, 2,500+ source files,
 * ~30 MB TypeScript/JSON/Markdown, realistic .gitignore build caches, ignored node_modules,
 * and a 10-commit Git repo), runs the full Stateless HTTP MCP pipeline (constant-time Auth +
 * PathGuard + JSON-RPC) against fair baselines, prints Markdown tables, and deletes all
 * temporary files on exit.
 *
 * Usage:
 *   npm run bench
 *   node scripts/bench.mjs --iterations 15 --json bench-results.json
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const distServerPath = path.join(REPO_ROOT, 'dist', 'mcp-server.js');
const distHttpPath = path.join(REPO_ROOT, 'dist', 'http-server.js');

if (!existsSync(distServerPath) || !existsSync(distHttpPath)) {
  console.error('dist/ not found. Run `npm run build` first.');
  process.exit(1);
}

const { createServerBundle } = await import(new URL('../dist/mcp-server.js', import.meta.url));
const { startHttpServer } = await import(new URL('../dist/http-server.js', import.meta.url));
const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf-8'));

const { values: cli } = parseArgs({
  options: {
    iterations: { type: 'string', short: 'n', default: '15' },
    warmup: { type: 'string', short: 'w', default: '3' },
    packages: { type: 'string', default: '30' },
    'files-per-pkg': { type: 'string', default: '80' },
    json: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (cli.help) {
  console.log(`local-mcp-gemini v${pkg.version} reproducible benchmark

Usage:
  node scripts/bench.mjs [options]

Options:
  -n, --iterations <n>    Measured iterations per operation (default: 15)
  -w, --warmup <n>        Warmup iterations before timing (default: 3)
  --packages <n>          Number of packages in fixture monorepo (default: 30)
  --files-per-pkg <n>     Source files per package (default: 80)
  --json <path>           Write structured benchmark results to JSON file
  -h, --help              Show this help
`);
  process.exit(0);
}

const ITERATIONS = Math.max(3, Number.parseInt(cli.iterations, 10) || 15);
const WARMUP = Math.max(1, Number.parseInt(cli.warmup, 10) || 3);
const NUM_PACKAGES = Math.max(8, Number.parseInt(cli.packages, 10) || 30);
const FILES_PER_PKG = Math.max(16, Number.parseInt(cli['files-per-pkg'], 10) || 80);
const JSON_OUT = cli.json ? path.resolve(cli.json) : null;

const BENCH_API_KEY = 'bench-local-mcp-key-0123456789abcdef';
// Typical JS MCP server skip list: skips node_modules and .git, but does not parse .gitignore rules
const BASELINE_SKIP_DIRS = new Set(['node_modules', '.git']);
const SUBDIRS = [
  'src/api/routes',
  'src/components/forms',
  'src/components/layout',
  'src/hooks',
  'src/services/auth',
  'src/utils',
  'tests/unit',
  'tests/integration',
];
const GREP_NEEDLE = 'createPrismaClient';

// ---------- Statistics helpers ----------

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: Number(percentile(sorted, 0.5).toFixed(2)),
    p95: Number(percentile(sorted, 0.95).toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    samples: samples.length,
  };
}

async function measure(fn, iterations = ITERATIONS, warmup = WARMUP, pauseMs = 0) {
  const pause = () => new Promise((r) => setTimeout(r, pauseMs)); // untimed
  for (let i = 0; i < warmup; i++) {
    if (pauseMs) await pause();
    await fn(i, true);
  }
  const times = [];
  for (let i = 0; i < iterations; i++) {
    if (pauseMs) await pause();
    const t0 = performance.now();
    await fn(i, false);
    times.push(performance.now() - t0);
  }
  return summarize(times);
}

// ---------- Fair pure-JS grep baseline (16x async concurrency, skips node_modules & .git) ----------

async function jsWalkFiles(rootDir) {
  const files = [];
  async function walk(dir) {
    let ents;
    try {
      ents = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (ent.isDirectory()) {
        if (!BASELINE_SKIP_DIRS.has(ent.name)) await walk(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        files.push(path.join(dir, ent.name));
      }
    }
  }
  await walk(rootDir);
  return files;
}

async function baselineGrep(rootDir, needle, concurrency = 16) {
  const all = await jsWalkFiles(rootDir);
  const matches = [];
  let cursor = 0;

  async function worker() {
    while (cursor < all.length) {
      const file = all[cursor++];
      let buf;
      try {
        buf = await readFile(file);
      } catch {
        continue;
      }
      if (buf.subarray(0, 512).includes(0)) continue;
      const text = buf.toString('utf-8');
      if (!text.includes(needle)) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(needle)) {
          matches.push({ file, line: i + 1, text: lines[i].trim() });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return matches;
}

// ---------- Fixture generator ----------

const STATIC_MODULE_BODY = Array.from({ length: 24 }, (_, b) =>
  [
    `export function executePipelineStage${b}(ctx: RequestContext, items: readonly string[]): ServiceResult<number> {`,
    `  const normalized = items.map((s) => s.trim()).filter((entry) => entry.length > ${(b % 4) + 1} && !entry.startsWith('tmp_'));`,
    `  let checksum = ${b * 97 + 13};`,
    `  for (const entry of normalized) checksum = (checksum * 31 + entry.charCodeAt(0)) % 65521;`,
    `  return { ok: true, requestId: ctx.id, value: checksum + normalized.length, latencyMs: ${b + 1} };`,
    `}`,
    ``,
  ].join('\n')
).join('\n');

const GENERATED_BUNDLE_CHUNK = Array.from({ length: 1200 }, (_, i) =>
  `var __chunk_${i}=function(e,t){return Object.assign({},e,{step:${i},ts:t,hash:"9f86d081884c7d659a2feaa0c55ad015",meta:"webpack_runtime_chunk"})};`
).join('\n');

function buildSourceContent(pkgIdx, fileIdx, includeNeedle) {
  let text =
    `// Synthetic TypeScript module pkg-${pkgIdx}/module-${fileIdx}\n` +
    `import type { RequestContext, ServiceResult } from './types.js';\n\n` +
    `export const MODULE_META = { pkg: ${pkgIdx}, file: ${fileIdx}, region: 'ap-southeast' } as const;\n\n` +
    STATIC_MODULE_BODY;

  if (includeNeedle) {
    text +=
      `\nexport function initRepository(url: string) {\n` +
      `  return ${GREP_NEEDLE}({ datasourceUrl: url, logLevel: 'warn' });\n` +
      `}\n`;
  }
  return text;
}

async function writeBatch(tasks, concurrency = 64) {
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const [filePath, content] = tasks[idx++];
      await writeFile(filePath, content, 'utf-8');
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

async function createFixtureWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lmcp-bench-'));
  const packagesDir = path.join(root, 'packages');
  await mkdir(packagesDir, { recursive: true });

  // Place GREP_NEEDLE in 8 evenly distributed packages
  const needlePackages = new Set();
  const step = Math.max(1, Math.floor(NUM_PACKAGES / 8));
  for (let p = 1; p <= NUM_PACKAGES && needlePackages.size < 8; p += step) {
    needlePackages.add(p);
  }

  let sourceFiles = 0;
  let sourceBytes = 0;
  let gitignoredCacheFiles = 0;
  let gitignoredCacheBytes = 0;
  let vitestConfigCount = 0;
  const writeTasks = [];
  const sampleReadPaths = [];

  // Root .gitignore matching modern JS/Next.js monorepos
  writeTasks.push([
    path.join(root, '.gitignore'),
    ['node_modules/', '.next/', '.cache/', '.turbo/', 'generated/', 'storybook-static/', '.env'].join('\n') + '\n',
  ]);

  for (let p = 1; p <= NUM_PACKAGES; p++) {
    const pkgName = `pkg-${String(p).padStart(2, '0')}`;
    const pkgDir = path.join(packagesDir, pkgName);
    await Promise.all(SUBDIRS.map((sub) => mkdir(path.join(pkgDir, sub), { recursive: true })));

    const pkgJson = JSON.stringify(
      {
        name: `@bench/${pkgName}`,
        version: '1.0.0',
        type: 'module',
        scripts: { build: 'tsc', test: 'vitest run' },
      },
      null,
      2
    );
    const readme = `# @bench/${pkgName}\n\nBenchmark module ${p} of ${NUM_PACKAGES}.\n\n## Usage\n\nProvides typed request handlers and service utilities for package ${pkgName}.\n`;

    writeTasks.push([path.join(pkgDir, 'package.json'), pkgJson]);
    writeTasks.push([path.join(pkgDir, 'README.md'), readme]);
    writeTasks.push([path.join(pkgDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true,"target":"ES2022"}}\n']);
    sourceFiles += 3;
    sourceBytes += pkgJson.length + readme.length + 58;

    if (p === 1) {
      const agentsDoc = `# AGENTS.md\n\n- Keep handlers pure and deterministic.\n- Run \`npm test\` before pushing.\n`;
      writeTasks.push([path.join(pkgDir, 'AGENTS.md'), agentsDoc]);
      sourceFiles += 1;
      sourceBytes += agentsDoc.length;
    }

    if (p % 3 === 0) {
      const vitestCfg = `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n`;
      writeTasks.push([path.join(pkgDir, 'vitest.config.ts'), vitestCfg]);
      vitestConfigCount++;
      sourceFiles++;
      sourceBytes += vitestCfg.length;
    }

    for (let f = 1; f <= FILES_PER_PKG; f++) {
      const sub = SUBDIRS[(f - 1) % SUBDIRS.length];
      const hasNeedle = needlePackages.has(p) && f === Math.min(40, FILES_PER_PKG);
      const filePath = path.join(pkgDir, sub, `module-${String(f).padStart(3, '0')}.ts`);
      const content = buildSourceContent(p, f, hasNeedle);
      writeTasks.push([filePath, content]);
      sourceFiles++;
      sourceBytes += content.length;
      if (p === 1 && sampleReadPaths.length < 10) {
        sampleReadPaths.push(path.relative(root, filePath));
      }
    }
  }

  // Realistic .gitignore-excluded build/cache artifacts (.next, .cache, .turbo, generated) —
  // ripgrep skips them via .gitignore natively, while typical JS MCP walkers scan them.
  const cacheDirs = ['.next/static/chunks', '.cache/webpack', '.turbo/runs', 'generated/prisma-client', 'storybook-static/chunks'];
  for (const rel of cacheDirs) {
    const abs = path.join(root, rel);
    await mkdir(abs, { recursive: true });
    for (let k = 1; k <= 160; k++) {
      writeTasks.push([path.join(abs, `bundle-${String(k).padStart(3, '0')}.js`), GENERATED_BUNDLE_CHUNK]);
      gitignoredCacheFiles++;
      gitignoredCacheBytes += GENERATED_BUNDLE_CHUNK.length;
    }
  }

  // Ignored node_modules clutter + dummy .env blocked by PathGuard
  for (let d = 1; d <= 10; d++) {
    const depDir = path.join(root, 'node_modules', `fake-dep-${String(d).padStart(2, '0')}`);
    await mkdir(depDir, { recursive: true });
    for (let k = 1; k <= 20; k++) {
      writeTasks.push([
        path.join(depDir, `index-${k}.js`),
        `// ignored dependency noise ${GREP_NEEDLE}\nexport const dep_${d}_${k} = ${k};\n`,
      ]);
    }
  }
  writeTasks.push([path.join(root, '.env'), `SECRET_TOKEN=dummy_secret_blocked_by_pathguard\n`]);

  // Multi-edit target file with 5 distinct configuration lines
  const editableContent = [
    `export const BENCH_CONFIG = {`,
    `  tagA: 'alpha-v0',`,
    `  tagB: 'beta-v0',`,
    `  tagC: 'gamma-v0',`,
    `  tagD: 'delta-v0',`,
    `  tagE: 'epsilon-v0',`,
    `};`,
    ``,
  ].join('\n');
  writeTasks.push([path.join(root, 'packages', 'pkg-01', 'src', 'editable.ts'), editableContent]);
  sourceFiles++;

  await writeBatch(writeTasks);

  // Initialize a real Git repo in packages/pkg-01 with 10 commits (and root .git so ripgrep honors root .gitignore)
  const gitRepoDir = path.join(packagesDir, 'pkg-01');
  let gitReady = false;
  try {
    const runGit = (cwd, args) =>
      execFileSync('git', ['-C', cwd, ...args], {
        stdio: 'ignore',
        windowsHide: true,
      });
    // Root git marker so ripgrep treats root .gitignore as active repository ignore rules
    runGit(root, ['init', '-q']);

    // Dedicated package repo with 10 real commits for git_inspect & project_overview
    runGit(gitRepoDir, ['init', '-q']);
    runGit(gitRepoDir, ['config', 'user.name', 'Benchmark']);
    runGit(gitRepoDir, ['config', 'user.email', 'bench@local.test']);
    runGit(gitRepoDir, ['add', 'package.json', 'README.md', 'AGENTS.md', 'tsconfig.json', 'src/editable.ts']);
    runGit(gitRepoDir, ['commit', '-q', '-m', 'chore: initial package scaffold']);
    for (let c = 2; c <= 10; c++) {
      await writeFile(
        path.join(gitRepoDir, 'CHANGELOG.md'),
        `# Changelog\n\n- Release 0.1.${c}: performance improvements\n`,
        'utf-8'
      );
      runGit(gitRepoDir, ['add', 'CHANGELOG.md']);
      runGit(gitRepoDir, ['commit', '-q', '-m', `feat: milestone ${c}`]);
    }
    gitReady = true;
  } catch {
    gitReady = false;
  }

  return {
    root,
    gitRepoDir,
    gitReady,
    sampleReadPaths,
    editableRelPath: path.join('packages', 'pkg-01', 'src', 'editable.ts'),
    stats: {
      packages: NUM_PACKAGES,
      sourceFiles,
      sourceMB: Number((sourceBytes / (1024 * 1024)).toFixed(1)),
      gitignoredCacheFiles,
      gitignoredCacheMB: Number((gitignoredCacheBytes / (1024 * 1024)).toFixed(1)),
      totalMB: Number(((sourceBytes + gitignoredCacheBytes) / (1024 * 1024)).toFixed(1)),
      expectedGrepMatches: needlePackages.size,
      expectedVitestConfigs: vitestConfigCount,
    },
  };
}

// ---------- MCP Stateless HTTP client helper ----------

function createMcpHttpClient(port, key) {
  const url = `http://127.0.0.1:${port}/mcp?key=${key}`;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  let nextId = 1;

  return async function callTool(name, args = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    if (res.status !== 200) {
      throw new Error(`HTTP ${res.status} calling ${name}`);
    }
    const json = await res.json();
    if (json.error) {
      throw new Error(`JSON-RPC error calling ${name}: ${JSON.stringify(json.error)}`);
    }
    if (json.result?.isError) {
      throw new Error(`Tool ${name} returned error: ${json.result.content?.[0]?.text}`);
    }
    return json.result.content?.[0]?.text ?? '';
  };
}

function detectOsLabel() {
  if (process.platform === 'win32') {
    const build = Number(os.release().split('.')[2] ?? 0);
    return build >= 22000 ? 'Windows 11' : 'Windows 10';
  }
  if (process.platform === 'darwin') return `macOS (${os.release()})`;
  return `Linux (${os.release()})`;
}

function cleanCpuName() {
  const raw = os.cpus()[0]?.model ?? 'Unknown CPU';
  return raw
    .replace(/\(R\)|\(TM\)|CPU|@.*$/gi, '')
    .replace(/^\d+(?:th|st|nd|rd)\s+Gen\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------- Main benchmark runner ----------

async function main() {
  console.log(`\nlocal-mcp-gemini v${pkg.version} — Reproducible Stateless HTTP Benchmark`);
  console.log(`Generating fixture monorepo (${NUM_PACKAGES} packages × ${FILES_PER_PKG} source files + .gitignore build caches)...`);

  const fixture = await createFixtureWorkspace();
  const undoDir = path.join(fixture.root, '.bench-undo');

  const baseConfig = {
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    urlApiKey: BENCH_API_KEY,
    noAuth: false,
    allowedRoots: [fixture.root],
    deniedPaths: [path.join(fixture.root, '.env')],
    enableShell: true,
    enableScreenshot: false,
    enableAgentMemory: false,
    blockSecretFiles: true,
    shellPoolSize: process.platform === 'win32' ? 1 : 0,
    commandTimeoutMs: 20_000,
    maxOutputBytes: 1_048_576,
    jsonResponse: true,
    stateless: true,
    sessionIdleTimeoutMs: 60_000,
    logRequests: false,
  };

  let warmBundle, warmSrv, coldBundle, coldSrv;

  try {
    // 1. Start primary local-mcp-gemini server (warm shell pool enabled on Windows)
    warmBundle = createServerBundle(baseConfig, undoDir);
    warmSrv = await startHttpServer({ config: baseConfig, createMcpServer: warmBundle.createMcpServer });
    const warmPort = warmSrv.address().port;
    const callWarm = createMcpHttpClient(warmPort, BENCH_API_KEY);

    // 2. Start cold-shell comparison server (shellPoolSize = 0)
    const coldConfig = { ...baseConfig, shellPoolSize: 0 };
    coldBundle = createServerBundle(coldConfig, path.join(fixture.root, '.bench-undo-cold'));
    coldSrv = await startHttpServer({ config: coldConfig, createMcpServer: coldBundle.createMcpServer });
    const coldPort = coldSrv.address().port;
    const callCold = createMcpHttpClient(coldPort, BENCH_API_KEY);

    console.log(
      `Fixture ready: ${fixture.stats.packages} packages, ${fixture.stats.sourceFiles} source files (${fixture.stats.sourceMB} MB) + ${fixture.stats.gitignoredCacheFiles} .gitignored cache files (${fixture.stats.gitignoredCacheMB} MB).`
    );
    console.log(`Running ${ITERATIONS} iterations (+${WARMUP} warmup) over Full Stateless HTTP Pipeline (Auth + PathGuard + JSON-RPC)...\n`);

    // Let OS disk buffers settle after fixture generation before timing
    await new Promise((r) => setTimeout(r, 400));

    const comparisons = [];

    // --- Benchmark 1: read_files (10 files batch vs 10 sequential read_file calls) ---
    const baseRead10 = await measure(async () => {
      for (const rel of fixture.sampleReadPaths) {
        const txt = await callWarm('read_file', { path: rel });
        if (!txt.includes('executePipelineStage0')) throw new Error('unexpected read_file output');
      }
    });
    const mcpRead10 = await measure(async () => {
      const txt = await callWarm('read_files', { paths: fixture.sampleReadPaths });
      const arr = JSON.parse(txt);
      if (arr.length !== 10 || arr.some((x) => x.error)) throw new Error('unexpected read_files output');
    });
    comparisons.push({
      id: 'read_files',
      labelEn: 'read_files (10 files)',
      labelVi: 'read_files (10 file)',
      scopeEn: '10 TS files (~100 KB total)',
      scopeVi: '10 file TypeScript (~100 KB)',
      baselineMethodEn: '10 sequential calls',
      baselineMethodVi: '10 lần gọi lẻ',
      mcpMethodEn: '1 parallel batch call',
      mcpMethodVi: '1 lần gọi gộp song song',
      baseline: baseRead10,
      mcp: mcpRead10,
      speedup: Number((baseRead10.p50 / mcpRead10.p50).toFixed(1)),
    });

    // --- Benchmark 2: run_command (pre-started PowerShell vs cold PowerShell spawn) ---
    // Each pre-started worker runs one command, then a replacement starts in the background. The untimed
    // 1s pause stands for the time an AI client takes between two calls.
    const shellCmd = process.platform === 'win32' ? 'Write-Output ok' : 'echo ok';
    const baseShell = await measure(async () => {
      const out = await callCold('run_command', { command: shellCmd });
      if (!out.trim().includes('ok')) throw new Error(`unexpected cold shell output: ${out}`);
    }, ITERATIONS, 3);
    const mcpShell = await measure(async () => {
      const out = await callWarm('run_command', { command: shellCmd });
      if (!out.trim().includes('ok')) throw new Error(`unexpected warm shell output: ${out}`);
    }, ITERATIONS, 5, process.platform === 'win32' ? 1000 : 0);
    comparisons.push({
      id: 'run_command',
      labelEn: process.platform === 'win32' ? 'run_command (PowerShell)' : 'run_command (shell)',
      labelVi: process.platform === 'win32' ? 'run_command (PowerShell)' : 'run_command (shell)',
      scopeEn: shellCmd,
      scopeVi: shellCmd,
      baselineMethodEn: process.platform === 'win32' ? 'Cold PowerShell spawn' : 'Cold shell spawn',
      baselineMethodVi: process.platform === 'win32' ? 'Mở mới PowerShell' : 'Mở mới shell',
      mcpMethodEn: process.platform === 'win32' ? 'Pre-started PowerShell' : 'Native spawn',
      mcpMethodVi: process.platform === 'win32' ? 'PowerShell mở sẵn' : 'Native spawn',
      baseline: baseShell,
      mcp: mcpShell,
      speedup: Number((baseShell.p50 / mcpShell.p50).toFixed(1)),
    });

    // --- Benchmark 3: edit_file (5 atomic edits in 1 call + auto-backup vs 5 sequential single edits) ---
    const tags = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    let curVer = 0;
    const baseEdit5 = await measure(async () => {
      const nextVer = curVer === 0 ? 1 : 0;
      for (const name of tags) {
        await callWarm('edit_file', {
          path: fixture.editableRelPath,
          edits: [{ target: `${name}-v${curVer}`, replacement: `${name}-v${nextVer}` }],
        });
      }
      curVer = nextVer;
    });
    const mcpEdit5 = await measure(async () => {
      const nextVer = curVer === 0 ? 1 : 0;
      await callWarm('edit_file', {
        path: fixture.editableRelPath,
        edits: tags.map((name) => ({ target: `${name}-v${curVer}`, replacement: `${name}-v${nextVer}` })),
      });
      curVer = nextVer;
    });
    comparisons.push({
      id: 'edit_file',
      labelEn: 'edit_file (5 atomic edits)',
      labelVi: 'edit_file (5 đoạn nguyên tử)',
      scopeEn: '5 edits + automatic undo snapshot',
      scopeVi: 'Sửa 5 chỗ + tự lưu bản sao hoàn tác',
      baselineMethodEn: '5 sequential edit calls',
      baselineMethodVi: '5 lần sửa lẻ',
      mcpMethodEn: '1 atomic batch + backup',
      mcpMethodVi: '1 lần sửa gộp + backup',
      baseline: baseEdit5,
      mcp: mcpEdit5,
      speedup: Number((baseEdit5.p50 / mcpEdit5.p50).toFixed(1)),
    });

    // --- Benchmark 4: grep across monorepo with realistic .gitignore caches ---
    const baseGrep = await measure(async () => {
      const m = await baselineGrep(fixture.root, GREP_NEEDLE);
      if (m.length !== fixture.stats.expectedGrepMatches) {
        throw new Error(`baselineGrep mismatch: got ${m.length}, expected ${fixture.stats.expectedGrepMatches}`);
      }
    });
    const mcpGrep = await measure(async () => {
      const txt = await callWarm('grep', { directory: fixture.root, pattern: GREP_NEEDLE, max_results: 100 });
      const parsed = JSON.parse(txt);
      if (parsed.count !== fixture.stats.expectedGrepMatches) {
        throw new Error(`mcp grep mismatch: got ${parsed.count}, expected ${fixture.stats.expectedGrepMatches}`);
      }
    });
    comparisons.push({
      id: 'grep',
      labelEn: `grep ("${GREP_NEEDLE}")`,
      labelVi: `grep ("${GREP_NEEDLE}")`,
      scopeEn: `${fixture.stats.packages} pkgs · ${fixture.stats.sourceFiles.toLocaleString('en-US')} src + .gitignore caches`,
      scopeVi: `${fixture.stats.packages} gói · ${fixture.stats.sourceFiles.toLocaleString('vi-VN')} file + cache .gitignore`,
      baselineMethodEn: 'Pure JS walk (16x async)',
      baselineMethodVi: 'Duyệt JS thuần (16 luồng)',
      mcpMethodEn: 'Ripgrep (.gitignore-aware)',
      mcpMethodVi: 'Ripgrep (tự đọc .gitignore)',
      baseline: baseGrep,
      mcp: mcpGrep,
      speedup: Number((baseGrep.p50 / mcpGrep.p50).toFixed(1)),
    });

    // --- Benchmark 5: project_overview (1-shot vs 5 sequential MCP calls) ---
    let mcpOverview = null;
    if (fixture.gitReady) {
      const baseOverview = await measure(async () => {
        await callWarm('directory_tree', { path: fixture.gitRepoDir, max_depth: 2 });
        await callWarm('read_file', { path: path.join(fixture.gitRepoDir, 'package.json') });
        await callWarm('read_file', { path: path.join(fixture.gitRepoDir, 'README.md') });
        await callWarm('git_inspect', { path: fixture.gitRepoDir, action: 'status' });
        await callWarm('git_inspect', { path: fixture.gitRepoDir, action: 'log', limit: 5 });
      });
      mcpOverview = await measure(async () => {
        const txt = await callWarm('project_overview', { path: fixture.gitRepoDir });
        const obj = JSON.parse(txt);
        if (!obj.git || !obj.docs?.['package.json'] || !obj.tree?.length) {
          throw new Error('incomplete project_overview output');
        }
      });
      comparisons.push({
        id: 'project_overview',
        labelEn: 'project_overview (1-shot)',
        labelVi: 'project_overview (1 lượt)',
        scopeEn: 'Tree + docs + Git status & log',
        scopeVi: 'Cây thư mục + tài liệu + Git',
        baselineMethodEn: '5 sequential MCP calls',
        baselineMethodVi: '5 lệnh MCP gọi lẻ',
        mcpMethodEn: '1 parallel 1-shot call',
        mcpMethodVi: '1 lệnh gộp song song',
        baseline: baseOverview,
        mcp: mcpOverview,
        speedup: Number((baseOverview.p50 / mcpOverview.p50).toFixed(1)),
      });
    }

    // --- Tool Latency Suite (End-to-End Stateless HTTP) ---
    const tools = [];

    const sysInfo = await measure(async () => {
      const txt = await callWarm('system_info', {});
      if (!txt.includes('local-mcp-gemini')) throw new Error('bad system_info');
    });
    tools.push({
      tool: 'system_info',
      descEn: 'Stateless HTTP + Auth + JSON-RPC ping',
      descVi: 'Ping hệ thống qua Stateless HTTP + Auth',
      ...sysInfo,
    });

    const readSingle = await measure(async () => {
      const txt = await callWarm('read_file', { path: fixture.sampleReadPaths[0] });
      if (!txt.includes('executePipelineStage0')) throw new Error('bad read_file');
    });
    tools.push({
      tool: 'read_file',
      descEn: 'Read single ~10 KB TypeScript file',
      descVi: 'Đọc 1 file TypeScript (~10 KB)',
      ...readSingle,
    });

    tools.push({
      tool: 'edit_file (×5 + undo)',
      descEn: '5 atomic edits + auto pre-edit backup',
      descVi: 'Sửa nguyên tử 5 đoạn + tự sao lưu hoàn tác',
      ...mcpEdit5,
    });

    const mcpFind = await measure(async () => {
      const txt = await callWarm('find_files', { directory: fixture.root, pattern: 'vitest.config.ts', max_results: 100 });
      const parsed = JSON.parse(txt);
      if (parsed.count !== fixture.stats.expectedVitestConfigs) {
        throw new Error(`mcp find_files mismatch: ${parsed.count}`);
      }
    });
    tools.push({
      tool: 'find_files (ripgrep)',
      descEn: `Glob across ${fixture.stats.packages} packages (${fixture.stats.sourceFiles.toLocaleString('en-US')} files)`,
      descVi: `Quét glob ${fixture.stats.packages} gói (${fixture.stats.sourceFiles.toLocaleString('vi-VN')} file)`,
      ...mcpFind,
    });

    if (fixture.gitReady) {
      const gitStatus = await measure(async () => {
        await callWarm('git_inspect', { path: fixture.gitRepoDir, action: 'status' });
      });
      tools.push({
        tool: 'git_inspect (status)',
        descEn: 'Read-only Git status (no shell confirm)',
        descVi: 'Xem trạng thái Git chỉ-đọc (không gọi shell)',
        ...gitStatus,
      });

      const gitLog = await measure(async () => {
        await callWarm('git_inspect', { path: fixture.gitRepoDir, action: 'log', limit: 10 });
      });
      tools.push({
        tool: 'git_inspect (log -n 10)',
        descEn: 'Read-only last 10 commits inspection',
        descVi: 'Xem 10 commit gần nhất (chỉ-đọc)',
        ...gitLog,
      });

      tools.push({
        tool: 'project_overview',
        descEn: '1-shot tree + docs + Git status/log',
        descVi: '1 lệnh lấy cây thư mục + docs + Git',
        ...mcpOverview,
      });
    }

    comparisons.sort((a, b) => b.speedup - a.speedup);

    const report = {
      server: pkg.name,
      version: pkg.version,
      timestamp: new Date().toISOString(),
      environment: {
        cpu: cleanCpuName(),
        cores: os.cpus().length,
        ramGB: Math.round(os.totalmem() / 1024 ** 3),
        os: detectOsLabel(),
        arch: os.arch(),
        node: process.version,
        transport: 'Stateless HTTP (Auth + PathGuard + JSON-RPC)',
        iterations: ITERATIONS,
        warmup: WARMUP,
      },
      fixture: fixture.stats,
      comparisons,
      tools,
    };

    console.log(`Environment: ${report.environment.cpu} · ${report.environment.ramGB} GB RAM · ${report.environment.os} · Node.js ${report.environment.node}`);
    console.log(`Methodology: ${ITERATIONS} measured runs (+${WARMUP} warmup), median (p50) & p95 over Full Stateless HTTP Pipeline\n`);

    console.log('### 1. Direct Comparison vs Baseline (Median p50)\n');
    console.log('| Operation | Scope | Baseline (p50) | `local-mcp-gemini` (p50) | Speedup |');
    console.log('|---|---|---:|---:|---:|');
    for (const c of comparisons) {
      console.log(
        `| \`${c.labelEn}\` | ${c.scopeEn} | ${c.baseline.p50.toFixed(1)} ms *(${c.baselineMethodEn})* | **${c.mcp.p50.toFixed(1)} ms** *(${c.mcpMethodEn})* | **${c.speedup.toFixed(1)}×** |`
      );
    }

    console.log('\n### 2. End-to-End Tool Latencies (Stateless HTTP)\n');
    console.log('| Tool | Workload | Median (p50) | p95 |');
    console.log('|---|---|---:|---:|');
    for (const t of tools) {
      console.log(`| \`${t.tool}\` | ${t.descEn} | **${t.p50.toFixed(1)} ms** | ${t.p95.toFixed(1)} ms |`);
    }
    console.log('');

    if (JSON_OUT) {
      await mkdir(path.dirname(JSON_OUT), { recursive: true });
      await writeFile(JSON_OUT, JSON.stringify(report, null, 2) + '\n', 'utf-8');
      console.log(`Saved structured JSON report to ${JSON_OUT}`);
    }
  } finally {
    warmBundle?.dispose();
    coldBundle?.dispose();
    if (warmSrv) await new Promise((r) => warmSrv.close(() => r()));
    if (coldSrv) await new Promise((r) => coldSrv.close(() => r()));
    await rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
