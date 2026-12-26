import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';
import { AppError, type PathGuard } from './security.js';

export interface FindFilesOptions {
  directory: string;
  pattern: string;
  maxDepth: number;
  maxResults: number;
  includeIgnored?: boolean;
}

export interface GrepOptions {
  directory: string;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
  filePattern?: string;
  maxDepth: number;
  maxResults: number;
  contextLines: number;
  includeIgnored?: boolean;
  filesOnly?: boolean;
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
}

const DEFAULT_EXCLUDES = [
  '!**/.git/**',
  '!**/node_modules/**',
  '!**/dist/**',
  '!**/.next/**',
  '!**/coverage/**',
  '!**/target/**',
  '!**/build/**',
  '!**/.venv/**',
  '!**/__pycache__/**',
];

/**
 * Secret-file excludes pushed to ripgrep so it never wastes I/O or result budget on blocked files.
 * Safe templates (.env.example, .env.sample, .env.template, .env.dist, .env.defaults) stay visible.
 */
const SECRET_RG_EXCLUDES = [
  '!**/.env',
  '!**/*.env',
  '!**/.env.local',
  '!**/.env.prod*',
  '!**/.env.dev*',
  '!**/.env.test*',
  '!**/.env.bak*',
  '!**/.env.secret*',
  '!**/*.pem',
  '!**/*.key',
  '!**/*.p12',
  '!**/*.pfx',
  '!**/id_rsa',
  '!**/id_ed25519',
  '!**/id_ecdsa',
];

function escapeRgGlob(p: string): string {
  return p.replace(/\\/g, '/').replace(/[*?[\]{}!]/g, '[$&]');
}

function buildRipgrepGuardExcludes(dir: string, guard: PathGuard): string[] {
  const out: string[] = [];
  if (guard.blockSecretFiles) out.push(...SECRET_RG_EXCLUDES);
  for (const denied of guard.denied) {
    const rel = path.relative(dir, denied);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const escaped = escapeRgGlob(rel);
    out.push(`!${escaped}`, `!${escaped}/**`);
  }
  return out;
}

function hasRipgrep(): boolean {
  try {
    return Boolean(rgPath && existsSync(rgPath));
  } catch {
    return false;
  }
}

function globToRegExp(glob: string): RegExp {
  // Expand simple {a,b} brace patterns and convert * / ?
  let expr = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        expr += '.*';
        i += 2;
      } else {
        expr += '[^/\\\\]*';
        i++;
      }
    } else if (ch === '?') {
      expr += '.';
      i++;
    } else if (ch === '{') {
      const end = glob.indexOf('}', i + 1);
      if (end > i) {
        const parts = glob
          .slice(i + 1, end)
          .split(',')
          .map((p) => p.replace(/[.+^$|()[\]\\]/g, '\\$&'));
        expr += `(?:${parts.join('|')})`;
        i = end + 1;
      } else {
        expr += '\\{';
        i++;
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      expr += '\\' + ch;
      i++;
    } else {
      expr += ch;
      i++;
    }
  }
  return new RegExp(`^${expr}$`, process.platform === 'win32' ? 'i' : '');
}

interface RipgrepOutput {
  lines: string[];
  /** Search was cut short, so there may be more results than `lines`. */
  incomplete: boolean;
  timedOut: boolean;
}

function runRipgrepLines(args: string[], cwd: string, maxLines: number, timeoutMs = 20_000): Promise<RipgrepOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(rgPath, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const lines: string[] = [];
    let leftover = '';
    let errText = '';
    let stopped = false;
    let timedOut = false;
    child.stdout!.setEncoding('utf-8'); // keeps multi-byte characters intact across chunks

    const timer = setTimeout(() => {
      stopped = true;
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ lines, incomplete: true, timedOut });
    }, timeoutMs);

    child.stdout!.on('data', (chunk: string) => {
      if (stopped) return;
      leftover += chunk;
      let nl: number;
      while ((nl = leftover.indexOf('\n')) >= 0) {
        const line = leftover.slice(0, nl).replace(/\r$/, '');
        leftover = leftover.slice(nl + 1);
        if (line) {
          lines.push(line);
          if (lines.length >= maxLines) {
            stopped = true;
            try { child.kill(); } catch { /* ignore */ }
            break;
          }
        }
      }
    });

    child.stderr!.on('data', (chunk: Buffer) => {
      if (errText.length < 4096) errText += chunk.toString('utf-8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (!stopped && leftover.trim() && lines.length < maxLines) {
        lines.push(leftover.replace(/\r$/, ''));
      }
      // ripgrep exit codes: 0 = matches found, 1 = no matches, 2 = partial/error
      if (!stopped && code === 2 && lines.length === 0 && errText.trim()) {
        reject(new Error(errText.trim()));
        return;
      }
      resolve({ lines, incomplete: stopped, timedOut });
    });
  });
}

export async function findFilesFast(
  opts: FindFilesOptions,
  guard: PathGuard
): Promise<{ files: string[]; truncated: boolean; timedOut?: boolean; engine: 'ripgrep' | 'js' }> {
  const dir = await guard.resolveExisting(opts.directory);
  if (!(await stat(dir)).isDirectory()) {
    throw new AppError('INVALID_ARGUMENT', `Not a directory: ${dir}`);
  }

  if (hasRipgrep()) {
    const args = ['--files', '--color', 'never', '--max-depth', String(opts.maxDepth)];
    if (process.platform === 'win32') args.push('--glob-case-insensitive');
    const pat = opts.pattern.trim();
    if (pat && pat !== '*' && pat !== '**/*') {
      args.push('--glob', pat.includes('/') || pat.includes('\\') ? pat : `**/${pat}`);
    }
    // Excludes go last: ripgrep lets the last matching glob win
    if (opts.includeIgnored) args.push('--no-ignore', '--hidden');
    else for (const ex of DEFAULT_EXCLUDES) args.push('--glob', ex);
    for (const ex of buildRipgrepGuardExcludes(dir, guard)) args.push('--glob', ex);
    args.push('.');

    // Request a bit over maxResults in case any remaining denied paths get filtered out
    const { lines: raw, incomplete, timedOut } = await runRipgrepLines(args, dir, opts.maxResults + 25);
    const out: string[] = [];
    for (const rel of raw) {
      const abs = path.resolve(dir, rel);
      if (!guard.isAllowed(abs)) continue;
      if (out.length >= opts.maxResults) {
        return { files: out, truncated: true, engine: 'ripgrep' };
      }
      out.push(abs);
    }
    return { files: out, truncated: incomplete, ...(timedOut ? { timedOut } : {}), engine: 'ripgrep' };
  }

  // Parallel JS fallback
  const re = globToRegExp(opts.pattern.trim() || '*');
  const out: string[] = [];
  let truncated = false;

  async function walk(cur: string, depth: number): Promise<void> {
    if (depth > opts.maxDepth || truncated) return;
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const ent of entries) {
      if (truncated) return;
      if (!opts.includeIgnored && (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist')) {
        continue;
      }
      const full = path.join(cur, ent.name);
      if (!guard.isAllowed(full)) continue;
      if (ent.isDirectory()) {
        subdirs.push(full);
      } else if (ent.isFile() && re.test(ent.name)) {
        out.push(full);
        if (out.length >= opts.maxResults) {
          truncated = true;
          return;
        }
      }
    }
    await Promise.all(subdirs.map((d) => walk(d, depth + 1)));
  }

  await walk(dir, 1);
  return { files: out, truncated, engine: 'js' };
}

export async function grepFast(
  opts: GrepOptions,
  guard: PathGuard
): Promise<{ matches: GrepMatch[]; files?: string[]; truncated: boolean; timedOut?: boolean; engine: 'ripgrep' | 'js' }> {
  const target = await guard.resolveExisting(opts.directory);
  // Accept a single file as well: search from its folder, limited to that file
  const singleFile = !(await stat(target)).isDirectory();
  const dir = singleFile ? path.dirname(target) : target;

  if (hasRipgrep()) {
    const args = opts.filesOnly
      ? ['--files-with-matches', '--color', 'never', '--max-depth', String(opts.maxDepth), '--max-filesize', '5M']
      : ['--json', '--max-depth', String(opts.maxDepth), '--max-filesize', '5M'];
    if (!opts.isRegex) args.push('--fixed-strings');
    if (!opts.caseSensitive) args.push('--ignore-case');
    if (!opts.filesOnly && opts.contextLines > 0) args.push('-C', String(opts.contextLines));
    if (!singleFile) {
      if (process.platform === 'win32') args.push('--glob-case-insensitive');
      if (opts.filePattern?.trim()) {
        const fp = opts.filePattern.trim();
        args.push('--glob', fp.includes('/') || fp.includes('\\') ? fp : `**/${fp}`);
      }
      // Excludes go last: ripgrep lets the last matching glob win
      if (opts.includeIgnored) args.push('--no-ignore', '--hidden');
      else for (const ex of DEFAULT_EXCLUDES) args.push('--glob', ex);
      for (const ex of buildRipgrepGuardExcludes(dir, guard)) args.push('--glob', ex);
    }
    args.push('--', opts.pattern, singleFile ? `./${path.basename(target)}` : '.');

    if (opts.filesOnly) {
      const { lines: raw, incomplete, timedOut } = await runRipgrepLines(args, dir, opts.maxResults + 25);
      const files: string[] = [];
      for (const rel of raw) {
        const abs = path.resolve(dir, rel);
        if (!guard.isAllowed(abs)) continue;
        if (files.length >= opts.maxResults) {
          return { matches: [], files, truncated: true, engine: 'ripgrep' };
        }
        files.push(abs);
      }
      return { matches: [], files, truncated: incomplete, ...(timedOut ? { timedOut } : {}), engine: 'ripgrep' };
    }

    // Oversample JSON events to account for begin/end/context/summary events
    const eventCap = Math.max(200, opts.maxResults * (opts.contextLines * 2 + 4));
    const { lines: rawLines, incomplete, timedOut } = await runRipgrepLines(args, dir, eventCap);

    const matches: GrepMatch[] = [];
    let pendingBefore: string[] = [];
    let lastMatch: GrepMatch | null = null;
    let lastFile = '';
    let truncated = incomplete;

    for (const raw of rawLines) {
      let ev: any;
      try {
        ev = JSON.parse(raw);
      } catch {
        continue;
      }
      if (ev.type === 'begin') {
        pendingBefore = [];
        lastMatch = null;
        lastFile = ev.data?.path?.text ?? '';
        continue;
      }
      if (ev.type === 'context' && opts.contextLines > 0) {
        const lineText = String(ev.data?.lines?.text ?? '').replace(/\r?\n$/, '');
        const lineNo = Number(ev.data?.line_number ?? 0);
        if (lastMatch && lineNo > lastMatch.line && (lastMatch.after?.length ?? 0) < opts.contextLines) {
          (lastMatch.after ??= []).push(lineText);
        } else {
          pendingBefore.push(lineText);
          if (pendingBefore.length > opts.contextLines) pendingBefore.shift();
        }
        continue;
      }
      if (ev.type === 'match') {
        const rel = ev.data?.path?.text ?? lastFile;
        const abs = path.resolve(dir, rel);
        if (!guard.isAllowed(abs)) {
          pendingBefore = [];
          continue;
        }
        const lineText = String(ev.data?.lines?.text ?? '').replace(/\r?\n$/, '');
        const match: GrepMatch = {
          file: abs,
          line: Number(ev.data?.line_number ?? 0),
          text: lineText.length > 500 ? lineText.slice(0, 500) + '...' : lineText,
        };
        if (pendingBefore.length) {
          match.before = pendingBefore;
          pendingBefore = [];
        }
        matches.push(match);
        lastMatch = match;
        if (matches.length >= opts.maxResults) {
          truncated = true;
          break;
        }
      }
    }

    return { matches, truncated, ...(timedOut ? { timedOut } : {}), engine: 'ripgrep' };
  }

  // Fallback pure JS grep
  const found = singleFile ? { files: [target] } : await findFilesFast(
    {
      directory: dir,
      pattern: opts.filePattern?.trim() || '*',
      maxDepth: opts.maxDepth,
      maxResults: 2000,
      includeIgnored: opts.includeIgnored,
    },
    guard
  );
  const matcher = opts.isRegex
    ? new RegExp(opts.pattern, opts.caseSensitive ? '' : 'i')
    : null;
  const needle = opts.caseSensitive ? opts.pattern : opts.pattern.toLowerCase();
  const matches: GrepMatch[] = [];
  const matchedFiles: string[] = [];
  let truncated = false;

  for (const file of found.files) {
    if (truncated) break;
    let buf: Buffer;
    try {
      buf = await readFile(file);
    } catch {
      continue;
    }
    if (buf.length > 2 * 1024 * 1024 || buf.subarray(0, 512).includes(0)) continue;
    const lines = buf.toString('utf-8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hit = matcher
        ? matcher.test(line)
        : (opts.caseSensitive ? line : line.toLowerCase()).includes(needle);
      if (hit) {
        if (opts.filesOnly) {
          if (matchedFiles.length >= opts.maxResults) {
            truncated = true;
          } else {
            matchedFiles.push(file);
          }
          break;
        }
        const m: GrepMatch = {
          file,
          line: i + 1,
          text: line.length > 500 ? line.slice(0, 500) + '...' : line,
        };
        if (opts.contextLines > 0) {
          if (i > 0) m.before = lines.slice(Math.max(0, i - opts.contextLines), i);
          if (i + 1 < lines.length) m.after = lines.slice(i + 1, i + 1 + opts.contextLines);
        }
        matches.push(m);
        if (matches.length >= opts.maxResults) {
          truncated = true;
          break;
        }
      }
    }
  }
  return opts.filesOnly
    ? { matches: [], files: matchedFiles, truncated, engine: 'js' }
    : { matches, truncated, engine: 'js' };
}
