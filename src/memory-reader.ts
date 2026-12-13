import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type MemoryStoreName =
  | 'antigravity'
  | 'claude'
  | 'zcode'
  | 'codex'
  | 'dsh'
  | 'antigravity-legacy';

export interface MemoryQueryOptions {
  mode: 'Map' | 'Search' | 'New' | 'Read';
  query?: string;
  cwd?: string;
  projectHint?: string;
  stores?: string;
  days?: number;
  maxResults?: number;
  all?: boolean;
  memoryPath?: string;
  /** Override home dir for unit tests */
  homeDir?: string;
}

const QUARANTINED_FILES = new Set(['reference-2fa-google-secrets.md']);

const REDACTION_RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED:PRIVATE_KEY]'],
  [/^[ \t]*(?:proxy-)?authorization[ \t]*:[ \t]*.*$/gim, '[REDACTED:AUTHORIZATION]'],
  [/\b(?:bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]{4,}/gi, '[REDACTED:AUTHORIZATION]'],
  [/^[ \t]*(?:set-)?cookie[ \t]*:[ \t]*.*$/gim, '[REDACTED:COOKIE]'],
  [/\botpauth:\/\/[^\s"']+/gi, '[REDACTED:TOTP_URI]'],
  [/\bjwt[ \t]*[:=][ \t]*[^\s]+/gi, '[REDACTED:JWT]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED:JWT]'],
  [/\b(?:github[ \t]*)?pat[ \t]*[:=][ \t]*[^\s]+/gi, '[REDACTED:TOKEN]'],
  [/\b(?:access|refresh)[ _-]?token[ \t]*[:=][ \t]*[^\s]+/gi, '[REDACTED:TOKEN]'],
  [/\bapi[ _-]?key[ \t]*[:=][ \t]*[^\s]+/gi, '[REDACTED:API_KEY]'],
  [/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/[^\s"']+/gi, '[REDACTED:DATABASE_URL]'],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s"']*/gi, '[REDACTED:URL_USERINFO]'],
  [/\bhttps?:\/\/[^\s"']*(?:webhook|hooks\.slack|discord(?:app)?\.com\/api\/webhooks)[^\s"']*/gi, '[REDACTED:WEBHOOK]'],
  [/(?<![\w-])(?:password|passwd|secret|token|credential|client[ _-]?secret)[ \t]*[:=][ \t]*[^\s]+/gi, '[REDACTED:CREDENTIAL]'],
  [/\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/g, '[REDACTED:API_KEY]'],
];

export function sanitizeMemoryText(text: string): string {
  let out = text;
  for (const [re, replacement] of REDACTION_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

function isQuarantined(fileName: string): boolean {
  return QUARANTINED_FILES.has(fileName.toLowerCase());
}

function toPathSlug(input: string): string {
  return input.replace(/[\\/]+$/, '').replace(/[:/\\.\s]/g, '-').toLowerCase();
}

function toZCodeSlug(projectPath: string): string {
  const norm = path.resolve(projectPath).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  const leaf = path.basename(norm);
  if (!leaf) return '';
  const hash = createHash('sha256').update(norm, 'utf-8').digest('hex').slice(0, 16);
  return `${leaf}-${hash}`;
}

function isWithinRoot(target: string, root: string): boolean {
  const fullTarget = path.resolve(target);
  const fullRoot = path.resolve(root);
  const prefix = fullRoot.endsWith(path.sep) ? fullRoot : fullRoot + path.sep;
  if (process.platform === 'win32') {
    return fullTarget.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return fullTarget.startsWith(prefix);
}

async function hasSymlinkBetween(filePath: string, root: string): Promise<boolean> {
  const fullRoot = path.resolve(root);
  let cur = path.resolve(filePath);
  const cmp = (a: string, b: string) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

  try {
    if ((await lstat(fullRoot)).isSymbolicLink()) return true;
  } catch {
    return true;
  }
  while (true) {
    try {
      if ((await lstat(cur)).isSymbolicLink()) return true;
    } catch {
      return true;
    }
    if (cmp(cur, fullRoot)) return false;
    const parent = path.dirname(cur);
    if (parent === cur) return true;
    cur = parent;
  }
}

interface FileEntry {
  fullPath: string;
  name: string;
  mtimeMs: number;
  size: number;
}

interface MemoryScope {
  store: MemoryStoreName;
  scope: string;
  memoryDir: string;
  files: FileEntry[];
  likelyCurrent: boolean;
  isGlobal: boolean;
  priority: number;
}

async function listMarkdownSafe(dir: string, allowRoot: string): Promise<FileEntry[]> {
  if (!existsSync(dir)) return [];
  try {
    if ((await lstat(dir)).isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const results: FileEntry[] = [];
  const skipDirs = new Set(['.git', '.codex-baseline', 'node_modules']);

  async function walk(cur: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    const tasks: Promise<void>[] = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (!isWithinRoot(full, allowRoot)) continue;
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name.toLowerCase())) tasks.push(walk(full));
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        tasks.push(
          stat(full)
            .then((st) => {
              results.push({ fullPath: full, name: ent.name, mtimeMs: st.mtimeMs, size: st.size });
            })
            .catch(() => {})
        );
      }
    }
    await Promise.all(tasks);
  }

  await walk(dir);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function getRoots(home: string) {
  return {
    antigravity: path.join(home, '.gemini', 'memory'),
    antigravityLegacy: path.join(home, '.gemini', 'antigravity', 'knowledge'),
    claude: path.join(home, '.claude', 'projects'),
    zcode: path.join(home, '.zcode', 'cli', 'memories', 'projects'),
    codex: path.join(home, '.codex', 'memories'),
    dsh: path.join(home, '.dsh'),
  };
}

function extractDshLessons(raw: string): string {
  const m = /^##\s+5\.\s+.*$/m.exec(raw);
  return m ? raw.slice(m.index).trim() : '';
}

function buildHints(cwd: string, hint: string, home: string) {
  const claudeSlugs = new Set<string>();
  const zcodeSlugs = new Set<string>();
  const leaves: string[] = [];

  if (hint.trim()) {
    const h = hint.trim();
    claudeSlugs.add(toPathSlug(h));
    if (/^[a-zA-Z]:[\\/]|[\\/]/.test(h)) {
      const zs = toZCodeSlug(h);
      if (zs) zcodeSlugs.add(zs);
      leaves.push(path.basename(h.replace(/[\\/]+$/, '')).toLowerCase());
    } else {
      leaves.push(h.toLowerCase());
    }
  } else if (cwd) {
    let cur = path.resolve(cwd);
    while (true) {
      claudeSlugs.add(toPathSlug(cur));
      const zs = toZCodeSlug(cur);
      if (zs) zcodeSlugs.add(zs);
      const leaf = path.basename(cur).toLowerCase();
      if (leaf.length >= 3) leaves.push(leaf);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  return {
    claudeSlugs,
    zcodeSlugs,
    primaryLeaf: leaves[0] ?? '',
    hintNorm: hint.trim() ? toPathSlug(hint.trim()) : '',
    globalClaudeSlug: toPathSlug(home),
  };
}

async function discoverScopes(
  stores: Set<string>,
  cwd: string,
  hint: string,
  home: string
): Promise<MemoryScope[]> {
  const roots = getRoots(home);
  const hints = buildHints(cwd, hint, home);
  const scopes: MemoryScope[] = [];

  const matchesSlug = (store: MemoryStoreName, slug: string): boolean => {
    const s = slug.toLowerCase();
    if (store === 'claude' || store === 'antigravity') {
      if (hints.claudeSlugs.has(s)) return true;
      if (hints.hintNorm.length >= 3 && s.includes(hints.hintNorm)) return true;
      return false;
    }
    if (store === 'zcode') {
      if (hints.zcodeSlugs.has(s)) return true;
      const p = hints.primaryLeaf;
      if (p.length >= 3 && (s === p || s.startsWith(p + '-') || s.startsWith(p.replace(/\./g, '-') + '-'))) {
        return true;
      }
      return false;
    }
    if (store === 'antigravity-legacy') {
      const p = hints.primaryLeaf.replace(/[^a-z0-9]+/g, '');
      const sn = s.replace(/[^a-z0-9]+/g, '');
      return p.length >= 3 && sn.includes(p);
    }
    return false;
  };

  const tasks: Promise<void>[] = [];

  // 1. Antigravity
  if (stores.has('antigravity') && existsSync(roots.antigravity)) {
    const globalDir = path.join(roots.antigravity, '_global');
    if (existsSync(globalDir)) {
      tasks.push(
        listMarkdownSafe(globalDir, roots.antigravity).then((files) => {
          scopes.push({
            store: 'antigravity',
            scope: '_global',
            memoryDir: globalDir,
            files,
            likelyCurrent: false,
            isGlobal: true,
            priority: 2,
          });
        })
      );
    }
    const projDir = path.join(roots.antigravity, 'projects');
    if (existsSync(projDir)) {
      tasks.push(
        readdir(projDir, { withFileTypes: true })
          .then((dirs) =>
            Promise.all(
              dirs
                .filter((d) => d.isDirectory() && !d.isSymbolicLink())
                .map(async (d) => {
                  const full = path.join(projDir, d.name);
                  const files = await listMarkdownSafe(full, roots.antigravity);
                  const match = matchesSlug('antigravity', d.name);
                  scopes.push({
                    store: 'antigravity',
                    scope: d.name,
                    memoryDir: full,
                    files,
                    likelyCurrent: match,
                    isGlobal: false,
                    priority: match ? 0 : 5,
                  });
                })
            ).then(() => {})
          )
          .catch(() => {})
      );
    }
  }

  // 2. Claude Code (read-only)
  if (stores.has('claude') && existsSync(roots.claude)) {
    tasks.push(
      readdir(roots.claude, { withFileTypes: true })
        .then((dirs) =>
          Promise.all(
            dirs
              .filter((d) => d.isDirectory() && !d.isSymbolicLink())
              .map(async (d) => {
                const memDir = path.join(roots.claude, d.name, 'memory');
                if (!existsSync(memDir)) return;
                const files = await listMarkdownSafe(memDir, roots.claude);
                const isGlobal = d.name.toLowerCase() === hints.globalClaudeSlug;
                const match = !isGlobal && matchesSlug('claude', d.name);
                scopes.push({
                  store: 'claude',
                  scope: d.name,
                  memoryDir: memDir,
                  files,
                  likelyCurrent: match,
                  isGlobal,
                  priority: match ? 0 : isGlobal ? 3 : 5,
                });
              })
          ).then(() => {})
        )
        .catch(() => {})
    );
  }

  // 3. ZCode (read-only)
  if (stores.has('zcode') && existsSync(roots.zcode)) {
    tasks.push(
      readdir(roots.zcode, { withFileTypes: true })
        .then((dirs) =>
          Promise.all(
            dirs
              .filter((d) => d.isDirectory() && !d.isSymbolicLink())
              .map(async (d) => {
                const memDir = path.join(roots.zcode, d.name, 'memory');
                if (!existsSync(memDir)) return;
                const files = await listMarkdownSafe(memDir, roots.zcode);
                const match = matchesSlug('zcode', d.name);
                const isGlobal = d.name.toLowerCase().startsWith('default-');
                scopes.push({
                  store: 'zcode',
                  scope: d.name,
                  memoryDir: memDir,
                  files,
                  likelyCurrent: match,
                  isGlobal,
                  priority: match ? 0 : isGlobal ? 3 : 5,
                });
              })
          ).then(() => {})
        )
        .catch(() => {})
    );
  }

  // 4. Codex (read-only)
  if (stores.has('codex') && existsSync(roots.codex)) {
    tasks.push(
      listMarkdownSafe(roots.codex, roots.codex).then((files) => {
        scopes.push({
          store: 'codex',
          scope: 'codex-memories',
          memoryDir: roots.codex,
          files,
          likelyCurrent: false,
          isGlobal: true,
          priority: 1,
        });
      })
    );
  }

  // 5. DSH (read-only)
  if (stores.has('dsh') && existsSync(roots.dsh)) {
    tasks.push(
      (async () => {
        const files: FileEntry[] = [];
        const agentsFile = path.join(roots.dsh, 'AGENTS.md');
        if (existsSync(agentsFile)) {
          try {
            const st = await lstat(agentsFile);
            if (!st.isSymbolicLink() && st.isFile()) {
              files.push({ fullPath: agentsFile, name: 'AGENTS.md', mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch { /* ignore */ }
        }
        const dshMem = path.join(roots.dsh, 'memory');
        if (existsSync(dshMem)) {
          files.push(...(await listMarkdownSafe(dshMem, roots.dsh)));
        }
        if (files.length) {
          scopes.push({
            store: 'dsh',
            scope: 'dsh-notes',
            memoryDir: roots.dsh,
            files,
            likelyCurrent: false,
            isGlobal: true,
            priority: 2,
          });
        }
      })()
    );
  }

  // 6. Antigravity legacy knowledge (read-only)
  if (stores.has('antigravity-legacy') && existsSync(roots.antigravityLegacy)) {
    tasks.push(
      readdir(roots.antigravityLegacy, { withFileTypes: true })
        .then((dirs) =>
          Promise.all(
            dirs
              .filter((d) => d.isDirectory() && !d.isSymbolicLink())
              .map(async (d) => {
                const artDir = path.join(roots.antigravityLegacy, d.name, 'artifacts');
                if (!existsSync(artDir)) return;
                const files = await listMarkdownSafe(artDir, roots.antigravityLegacy);
                const match = matchesSlug('antigravity-legacy', d.name);
                scopes.push({
                  store: 'antigravity-legacy',
                  scope: d.name,
                  memoryDir: artDir,
                  files,
                  likelyCurrent: match,
                  isGlobal: false,
                  priority: match ? 3 : 6,
                });
              })
          ).then(() => {})
        )
        .catch(() => {})
    );
  }

  await Promise.all(tasks);
  return scopes;
}

async function resolveAllowedRead(
  targetPath: string,
  home: string
): Promise<{ store: MemoryStoreName; dshAgentsOnly: boolean } | null> {
  const full = path.resolve(targetPath);
  if (!existsSync(full) || !full.toLowerCase().endsWith('.md')) return null;
  const roots = getRoots(home);

  const checks: Array<{
    root: string;
    store: MemoryStoreName;
    relMatch: (rel: string) => boolean;
    dshAgentsOnly?: (rel: string) => boolean;
  }> = [
    { root: roots.antigravity, store: 'antigravity', relMatch: (r) => /^(_global[\\/]|projects[\\/][^\\/]+[\\/]|README\.md$)/i.test(r) },
    { root: roots.antigravityLegacy, store: 'antigravity-legacy', relMatch: (r) => /^[^\\/]+[\\/]artifacts[\\/]/i.test(r) },
    { root: roots.claude, store: 'claude', relMatch: (r) => /^[^\\/]+[\\/]memory[\\/]/i.test(r) },
    { root: roots.zcode, store: 'zcode', relMatch: (r) => /^[^\\/]+[\\/]memory[\\/]/i.test(r) },
    { root: roots.codex, store: 'codex', relMatch: (r) => !/(^|[\\/])(\.git|\.codex-baseline)([\\/]|$)/i.test(r) },
    {
      root: roots.dsh,
      store: 'dsh',
      relMatch: (r) => r.toLowerCase() === 'agents.md' || /^memory[\\/]/i.test(r),
      dshAgentsOnly: (r) => r.toLowerCase() === 'agents.md',
    },
  ];

  for (const c of checks) {
    if (!isWithinRoot(full, c.root)) continue;
    if (await hasSymlinkBetween(full, c.root)) return null;
    const rel = path.relative(c.root, full);
    if (!c.relMatch(rel)) return null;
    return { store: c.store, dshAgentsOnly: Boolean(c.dshAgentsOnly?.(rel)) };
  }
  return null;
}

export async function queryAgentMemory(opts: MemoryQueryOptions): Promise<unknown[]> {
  const home = opts.homeDir ?? os.homedir();
  const maxResults = Math.min(100, Math.max(1, opts.maxResults ?? 10));

  if (opts.mode === 'Read') {
    const full = opts.memoryPath ? path.resolve(opts.memoryPath) : '';
    const resolved = full ? await resolveAllowedRead(full, home) : null;
    if (!resolved) {
      return [{ status: 'rejected', store: '', path: full, quarantined: false, lastModified: '', content: '' }];
    }
    const leaf = path.basename(full);
    const st = await stat(full);
    const lastModified = new Date(st.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    if (isQuarantined(leaf)) {
      return [{ status: 'quarantined', store: resolved.store, path: full, quarantined: true, lastModified, content: '' }];
    }
    let raw = await readFile(full, 'utf-8');
    if (resolved.dshAgentsOnly) raw = extractDshLessons(raw);
    return [{ status: 'ok', store: resolved.store, path: full, quarantined: false, lastModified, content: sanitizeMemoryText(raw) }];
  }

  const allStores = ['antigravity', 'claude', 'zcode', 'codex', 'dsh', 'antigravity-legacy'];
  const storeSet = new Set(
    opts.stores?.trim()
      ? opts.stores.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : allStores
  );

  const scopes = await discoverScopes(storeSet, opts.cwd ?? '', opts.projectHint ?? '', home);

  if (opts.mode === 'Map') {
    const rows = scopes
      .filter((sc) => sc.files.length > 0 || opts.all)
      .map((sc) => {
        const newest = sc.files[0];
        return {
          store: sc.store,
          scope: sc.scope,
          memoryDir: sc.memoryDir,
          fileCount: sc.files.length,
          newestFile: newest?.name ?? '',
          lastModified: newest ? new Date(newest.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z') : '',
          likelyCurrent: sc.likelyCurrent,
          isGlobalScope: sc.isGlobal,
          priority: sc.priority,
        };
      });
    rows.sort((a, b) =>
      Number(b.likelyCurrent) - Number(a.likelyCurrent) ||
      a.priority - b.priority ||
      b.lastModified.localeCompare(a.lastModified)
    );
    return rows.slice(0, maxResults);
  }

  if (opts.mode === 'New') {
    const cutoff = Date.now() - (opts.days ?? 14) * 86_400_000;
    const rows = [];
    for (const sc of scopes) {
      for (const f of sc.files) {
        if (f.mtimeMs < cutoff) continue;
        rows.push({
          store: sc.store,
          scope: sc.scope,
          fileName: f.name,
          path: f.fullPath,
          lastModified: new Date(f.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          sizeKB: Math.max(1, Math.ceil(f.size / 1024)),
          quarantined: isQuarantined(f.name),
        });
      }
    }
    rows.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
    return rows.slice(0, maxResults);
  }

  // Search
  const tokens = [...new Set((opts.query ?? '').toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [])];
  if (!tokens.length) return [];

  const targetScopes = opts.all
    ? scopes
    : scopes.filter((sc) => sc.likelyCurrent || sc.isGlobal);

  const now = Date.now();
  const matches: Array<{
    store: string;
    scope: string;
    fileName: string;
    path: string;
    score: number;
    lastModified: string;
    quarantined: boolean;
    snippet: string;
  }> = [];

  await Promise.all(
    targetScopes.flatMap((sc) =>
      sc.files.map(async (f) => {
        const lastModified = new Date(f.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const nameLower = f.name.toLowerCase();

        if (isQuarantined(f.name)) {
          if (tokens.every((t) => nameLower.includes(t))) {
            matches.push({
              store: sc.store,
              scope: sc.scope,
              fileName: f.name,
              path: f.fullPath,
              score: 110 - sc.priority * 8,
              lastModified,
              quarantined: true,
              snippet: '[QUARANTINED:SENSITIVE_MEMORY]',
            });
          }
          return;
        }

        let raw: string;
        try {
          raw = await readFile(f.fullPath, 'utf-8');
        } catch {
          return;
        }
        if (sc.store === 'dsh' && nameLower === 'agents.md') {
          raw = extractDshLessons(raw);
        }
        if (!raw.trim()) return;

        const contentLower = raw.toLowerCase();
        if (!tokens.every((t) => contentLower.includes(t) || nameLower.includes(t))) return;

        let score = 100 - sc.priority * 10;
        if (sc.store === 'antigravity-legacy') score -= 20;
        const heading = (/^\s*#{1,6}\s+(.+?)\s*$/m.exec(raw)?.[1] ?? '').toLowerCase();
        for (const t of tokens) {
          if (nameLower.includes(t)) score += 40;
          if (heading.includes(t)) score += 30;
          if (contentLower.includes(t)) score += 5;
        }
        const ageDays = (now - f.mtimeMs) / 86_400_000;
        if (ageDays <= 14) score += 10;
        else if (ageDays <= 45) score += 5;

        const lines = raw.split(/\r?\n/);
        let snippet = '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const low = trimmed.toLowerCase();
          if (tokens.some((t) => low.includes(t))) {
            snippet = trimmed.length > 240 ? trimmed.slice(0, 237) + '...' : trimmed;
            break;
          }
        }
        if (!snippet) {
          const first = lines.find((l) => l.trim())?.trim() ?? '';
          snippet = first.length > 240 ? first.slice(0, 237) + '...' : first;
        }

        matches.push({
          store: sc.store,
          scope: sc.scope,
          fileName: f.name,
          path: f.fullPath,
          score,
          lastModified,
          quarantined: false,
          snippet: sanitizeMemoryText(snippet),
        });
      })
    )
  );

  matches.sort((a, b) => b.score - a.score || b.lastModified.localeCompare(a.lastModified));
  return matches.slice(0, maxResults);
}
