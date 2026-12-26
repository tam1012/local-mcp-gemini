import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { queryAgentMemory } from '../memory-reader.js';
import { AppError, type PathGuard, toErrorResult } from '../security.js';
import type { ShellExecutor } from '../shell-pool.js';

const SAFE_REV_RE = /^[A-Za-z0-9._/^~@{}-]+$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'coverage', 'target', 'build', '.venv', '__pycache__']);
const OVERVIEW_FILES = ['AGENTS.md', 'CLAUDE.md', 'README-VI.md', 'README.md', 'package.json', 'pyproject.toml', 'Cargo.toml'];

function gitExe(): string {
  return process.platform === 'win32' ? 'git.exe' : 'git';
}

async function runGitReadOnly(
  shell: ShellExecutor,
  repoDir: string,
  gitArgs: string[],
  timeoutMs = 15_000,
  maxBytes = 256_000
) {
  return shell.spawnProcess(
    gitExe(),
    ['-C', repoDir, '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'safe.bareRepository=explicit', '--no-pager', ...gitArgs],
    repoDir,
    timeoutMs,
    maxBytes
  );
}

const GIT_SECRET_EXCLUDES = [
  ':!.env',
  ':!.env.*',
  ':!*.env',
  ':!**/.env',
  ':!**/.env.*',
  ':!*.pem',
  ':!*.key',
  ':!*.p12',
  ':!*.pfx',
  ':!**/id_rsa',
  ':!**/id_ed25519',
  ':!**/id_ecdsa',
];

function buildGitExcludes(repoDir: string, guard: PathGuard, safeRelFile?: string): string[] {
  const excludes: string[] = [];
  if (guard.blockSecretFiles) {
    const base = safeRelFile ? path.basename(safeRelFile).toLowerCase() : '';
    const isSafeTemplate =
      base === '.env.example' || base === '.env.sample' || base === '.env.template' || base === '.env.dist' || base === '.env.defaults';
    for (const ex of GIT_SECRET_EXCLUDES) {
      if (isSafeTemplate && (ex === ':!.env.*' || ex === ':!**/.env.*')) continue;
      excludes.push(ex);
    }
  }
  for (const denied of guard.denied) {
    const rel = path.relative(repoDir, denied);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      excludes.push(`:!${rel.replace(/\\/g, '/')}`);
    }
  }
  return excludes;
}

async function buildCompactTree(root: string, guard: PathGuard, maxDepth = 2, maxItems = 120): Promise<string[]> {
  const lines: string[] = [];
  let count = 0;

  async function walk(cur: string, depth: number, prefix: string): Promise<void> {
    if (depth > maxDepth || count >= maxItems) return;
    let ents;
    try {
      ents = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = ents
      .filter((e) => !SKIP_DIRS.has(e.name) && guard.isAllowed(path.join(cur, e.name)))
      .sort((a, b) => (a.isDirectory() ? 0 : 1) - (b.isDirectory() ? 0 : 1) || a.name.localeCompare(b.name));

    for (let i = 0; i < sorted.length; i++) {
      if (count >= maxItems) {
        lines.push(`${prefix}... (truncated)`);
        return;
      }
      const e = sorted[i];
      const last = i === sorted.length - 1;
      lines.push(`${prefix}${last ? '└── ' : '├── '}${e.name}${e.isDirectory() ? '/' : ''}`);
      count++;
      if (e.isDirectory() && !e.isSymbolicLink() && depth < maxDepth) {
        await walk(path.join(cur, e.name), depth + 1, prefix + (last ? '    ' : '│   '));
      }
    }
  }

  await walk(root, 1, '');
  return lines;
}

export function registerProjectTools(
  server: McpServer,
  config: AppConfig,
  guard: PathGuard,
  shell: ShellExecutor
): void {
  // 1. git_inspect (strictly read-only — never triggers destructive confirmation prompts)
  server.tool(
    'git_inspect',
    'Read-only Git inspection (status, diff, log, branch, show) without needing run_command. Automatically excludes .env files from diff output.',
    {
      path: z.string().describe('Project directory path inside allowed roots'),
      action: z.enum(['status', 'diff', 'log', 'branch', 'show']).default('status'),
      staged: z.boolean().optional().default(false).describe('For action="diff": inspect staged changes (--cached)'),
      stat_only: z.boolean().optional().default(false).describe('For action="diff" or "show": show summary stats only'),
      file: z.string().optional().describe('Optional relative file path to scope diff/log'),
      rev: z.string().optional().describe('Commit/branch ref for action="show" or "log" (e.g. "HEAD", "HEAD~1")'),
      limit: z.number().int().min(1).max(100).optional().default(15).describe('Max commits for action="log"'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: dirInput, action, staged, stat_only, file, rev, limit }) => {
      try {
        const repoDir = await guard.resolveExisting(dirInput);
        if (!(await stat(repoDir)).isDirectory()) {
          throw new AppError('INVALID_ARGUMENT', `Not a directory: ${repoDir}`);
        }

        if (rev !== undefined) {
          const trimmed = rev.trim();
          if (!trimmed || trimmed.startsWith('-') || !SAFE_REV_RE.test(trimmed)) {
            throw new AppError('INVALID_ARGUMENT', `Invalid git revision: "${rev}"`);
          }
        }

        let safeRelFile: string | undefined;
        if (file?.trim()) {
          const absFile = path.resolve(repoDir, file.trim());
          guard.resolve(absFile); // enforces sandbox + deny list
          safeRelFile = path.relative(repoDir, absFile);
        }

        let args: string[];
        if (action === 'status') {
          args = ['status', '--short', '--branch'];
        } else if (action === 'branch') {
          args = ['branch', '-a', '--no-color'];
        } else if (action === 'log') {
          args = ['log', '-n', String(limit), '--oneline', '--decorate'];
          if (rev?.trim()) args.push(rev.trim());
          if (safeRelFile) args.push('--', safeRelFile);
        } else if (action === 'show') {
          args = ['show', '--no-color', '--no-ext-diff', '--no-textconv'];
          if (stat_only) args.push('--stat');
          args.push(rev?.trim() || 'HEAD');
          args.push('--', safeRelFile ?? '.', ...buildGitExcludes(repoDir, guard, safeRelFile));
        } else {
          // diff
          args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
          if (staged) args.push('--cached');
          if (stat_only) args.push('--stat');
          args.push('--', safeRelFile ?? '.', ...buildGitExcludes(repoDir, guard, safeRelFile));
        }

        const res = await runGitReadOnly(shell, repoDir, args);
        if (res.truncated) {
          const output = res.stdout.trim();
          return {
            content: [{ type: 'text', text: `${output}\n... [git ${action} output truncated at 256KB; narrow with file= or stat_only=true]` }],
          };
        }
        if (res.exitCode !== 0) {
          throw new AppError('COMMAND_FAILED', `git ${action} failed: ${res.stderr.trim() || res.error || `exit ${res.exitCode}`}`);
        }
        const output = res.stdout.trim();
        return {
          content: [{ type: 'text', text: output || `(no ${action} output)` }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 2. project_overview (1-shot parallel project snapshot: tree + docs + git + memories)
  server.tool(
    'project_overview',
    'Get a fast 1-call overview of a project folder: 2-level directory tree, key config/doc previews (package.json, AGENTS.md, README), Git branch/status/recent commits, and matching cross-agent memories (if enabled).',
    {
      path: z.string().describe('Project directory path inside allowed roots'),
      max_doc_chars: z.number().int().min(400).max(8000).optional().default(2000),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: dirInput, max_doc_chars }) => {
      try {
        const dir = await guard.resolveExisting(dirInput);
        if (!(await stat(dir)).isDirectory()) {
          throw new AppError('INVALID_ARGUMENT', `Not a directory: ${dir}`);
        }

        const [tree, docs, gitInfo, memories] = await Promise.all([
          buildCompactTree(dir, guard, 2, 120),

          // Read key docs/manifests in parallel
          (async () => {
            const found: Record<string, string> = {};
            await Promise.all(
              OVERVIEW_FILES.map(async (name) => {
                const full = path.join(dir, name);
                if (!existsSync(full) || !guard.isAllowed(full)) return;
                try {
                  const st = await stat(full);
                  if (!st.isFile() || st.size > 512_000) return;
                  const raw = await readFile(full, 'utf-8');
                  found[name] = raw.length > max_doc_chars ? raw.slice(0, max_doc_chars) + '\n... (truncated)' : raw;
                } catch { /* skip */ }
              })
            );
            return found;
          })(),

          // Quick git snapshot (returns null if not a git repo)
          (async () => {
            const [stRes, logRes] = await Promise.all([
              runGitReadOnly(shell, dir, ['status', '--short', '--branch'], 5_000, 32_768),
              runGitReadOnly(shell, dir, ['log', '-n', '5', '--oneline', '--decorate'], 5_000, 16_384),
            ]);
            if (stRes.exitCode !== 0 && !stRes.truncated) return null;
            return {
              status: stRes.stdout.trim() + (stRes.truncated ? '\n... (truncated)' : ''),
              recentCommits: logRes.exitCode === 0 || logRes.truncated ? logRes.stdout.trim().split('\n').filter(Boolean) : [],
            };
          })(),

          // Matching cross-agent memories (when enabled)
          config.enableAgentMemory
            ? queryAgentMemory({ mode: 'Map', cwd: dir, maxResults: 5 }).catch(() => [])
            : Promise.resolve(null),
        ]);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                path: dir,
                tree,
                git: gitInfo,
                docs,
                ...(memories !== null ? { memoryScopes: memories } : {}),
              }),
            },
          ],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
