import { createHash, timingSafeEqual } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { access, lstat, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { normalizeUserPath } from './config.js';

export type ErrorCode =
  | 'ACCESS_DENIED'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'INVALID_ARGUMENT'
  | 'DISABLED'
  | 'UNSUPPORTED'
  | 'COMMAND_FAILED'
  | 'BACKUP_FAILED'
  | 'IO_ERROR';

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function toErrorResult(err: unknown) {
  if (err instanceof AppError) {
    return {
      content: [{ type: 'text' as const, text: `Error [${err.code}]: ${err.message}` }],
      structuredContent: { error: { code: err.code, message: err.message, ...err.details } },
      isError: true,
    };
  }
  const e = err as NodeJS.ErrnoException;
  let code: ErrorCode = 'IO_ERROR';
  if (e?.code === 'ENOENT') code = 'NOT_FOUND';
  else if (e?.code === 'EEXIST') code = 'ALREADY_EXISTS';
  else if (e?.code === 'EACCES' || e?.code === 'EPERM') code = 'ACCESS_DENIED';
  const msg = e?.message || String(err);
  return {
    content: [{ type: 'text' as const, text: `Error [${code}]: ${msg}` }],
    structuredContent: { error: { code, message: msg } },
    isError: true,
  };
}

const IS_WIN = process.platform === 'win32';
const SEP = path.sep;

function pathKey(p: string): string {
  const norm = path.resolve(p);
  return IS_WIN ? norm.toLowerCase() : norm;
}

interface PrefixEntry {
  key: string;
  prefix: string;
}

function buildEntries(paths: string[]): PrefixEntry[] {
  const unique = new Set<string>();
  for (const item of paths) {
    const abs = path.resolve(item);
    unique.add(abs);
    try {
      unique.add(realpathSync.native(abs));
    } catch {
      // path might not exist yet
    }
  }
  return [...unique].map((p) => {
    const key = pathKey(p);
    return { key, prefix: key.endsWith(SEP) ? key : key + SEP };
  });
}

function matchesAny(absPath: string, entries: PrefixEntry[]): boolean {
  const k = pathKey(absPath);
  for (const e of entries) {
    if (k === e.key || k + SEP === e.prefix || k.startsWith(e.prefix)) return true;
  }
  return false;
}

const SAFE_TEMPLATE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.defaults',
]);

export function isSecretFileName(absPath: string): boolean {
  const base = path.basename(absPath).replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase();
  if (!base || SAFE_TEMPLATE_NAMES.has(base)) return false;
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa') return true;
  return false;
}

/**
 * True for a .git entry or anything inside it. Files there (config, hooks) can make Git run
 * programs, so file tools must not change them. Handles Windows spellings such as ".git." and ".git::$DATA".
 */
export function isGitInternal(absPath: string): boolean {
  return absPath
    .split(/[\\/]/)
    .some((seg) => seg.replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase() === '.git');
}

function assertNotGitInternal(input: string, ...paths: string[]): void {
  if (paths.some(isGitInternal)) {
    throw new AppError('ACCESS_DENIED', `"${input}" is inside a .git folder, which file tools cannot modify`);
  }
}

export class PathGuard {
  readonly roots: string[];
  readonly denied: string[];
  readonly blockSecretFiles: boolean;
  private readonly rootEntries: PrefixEntry[];
  private readonly denyEntries: PrefixEntry[];

  constructor(roots: string[], denied: string[] = [], blockSecretFiles = true) {
    if (!roots.length) throw new Error('At least one allowed root is required');
    this.roots = roots.map((r) => path.resolve(r));
    this.denied = denied.map((d) => path.resolve(d));
    this.blockSecretFiles = blockSecretFiles;
    this.rootEntries = buildEntries(this.roots);
    this.denyEntries = buildEntries(this.denied);
  }

  isWithinRoots(absPath: string): boolean {
    return matchesAny(absPath, this.rootEntries);
  }

  isDenied(absPath: string): boolean {
    if (this.blockSecretFiles && isSecretFileName(absPath)) return true;
    return this.denyEntries.length > 0 && matchesAny(absPath, this.denyEntries);
  }

  isAllowed(absPath: string): boolean {
    return this.isWithinRoots(absPath) && !this.isDenied(absPath);
  }

  isRoot(absPath: string): boolean {
    const k = pathKey(absPath);
    return this.rootEntries.some((r) => k === r.key || k + SEP === r.prefix);
  }

  /** True when any explicitly denied path (MCP_DENY_PATHS) lives inside `dirPath`. */
  containsDeniedEntry(dirPath: string): boolean {
    if (!this.denyEntries.length) return false;
    const k = pathKey(dirPath);
    const prefix = k.endsWith(SEP) ? k : k + SEP;
    return this.denyEntries.some((e) => e.key.startsWith(prefix));
  }

  resolve(input: string): string {
    const norm = normalizeUserPath(input);
    const abs = path.isAbsolute(norm) ? path.resolve(norm) : path.resolve(this.roots[0], norm);
    if (!this.isWithinRoots(abs)) {
      throw new AppError('ACCESS_DENIED', `Path "${input}" is outside allowed roots`);
    }
    if (this.isDenied(abs)) {
      throw new AppError('ACCESS_DENIED', `Path "${input}" is explicitly blocked`);
    }
    return abs;
  }

  async resolveExisting(input: string): Promise<string> {
    const abs = this.resolve(input);
    await access(abs, constants.F_OK);
    const real = await realpath(abs);
    if (!this.isWithinRoots(real)) {
      throw new AppError('ACCESS_DENIED', `Symlink target for "${input}" escapes allowed roots`);
    }
    if (this.isDenied(real)) {
      throw new AppError('ACCESS_DENIED', `Symlink target for "${input}" points to a blocked path`);
    }
    return real;
  }

  /** Resolve an existing file that is about to be modified in place (e.g. edit_file). */
  async resolveExistingForWrite(input: string): Promise<string> {
    const abs = this.resolve(input);
    assertNotGitInternal(input, abs);
    const real = await this.resolveExisting(input);
    assertNotGitInternal(input, real);
    return real;
  }

  async resolveForWrite(input: string): Promise<string> {
    const abs = this.resolve(input);
    assertNotGitInternal(input, abs);
    let cur = abs;
    let hops = 0;
    while (true) {
      try {
        const real = await realpath(cur);
        if (!this.isAllowed(real)) {
          throw new AppError('ACCESS_DENIED', `Write target "${input}" resolves outside allowed paths`);
        }
        assertNotGitInternal(input, real);
        return abs;
      } catch (err) {
        if (err instanceof AppError) throw err;
      }
      // Check for dangling symlink pointing outside allowed roots
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) {
          const target = path.resolve(path.dirname(cur), await readlink(cur));
          if (!this.isAllowed(target)) {
            throw new AppError('ACCESS_DENIED', `Dangling symlink "${input}" targets disallowed path`);
          }
          assertNotGitInternal(input, target);
          if (++hops > 32) throw new AppError('INVALID_ARGUMENT', `Too many symlink hops for "${input}"`);
          cur = target;
          continue;
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      cur = parent;
    }
  }

  /** Resolve an entry about to be deleted or moved, without following it if it is a link. */
  async resolveLinkLeaf(input: string): Promise<string> {
    const abs = this.resolve(input);
    if (this.isRoot(abs)) return abs;
    const parentReal = await realpath(path.dirname(abs));
    if (!this.isAllowed(parentReal)) {
      throw new AppError('ACCESS_DENIED', `Parent of "${input}" is outside allowed paths`);
    }
    const leaf = path.join(parentReal, path.basename(abs));
    assertNotGitInternal(input, abs, leaf, await realpath(leaf).catch(() => leaf));
    return leaf;
  }

  async assertSubtreeSafe(rootPath: string): Promise<void> {
    const stack = [rootPath];
    while (stack.length) {
      const cur = stack.pop()!;
      if (this.isDenied(cur)) throw new AppError('ACCESS_DENIED', `Blocked path inside subtree: "${cur}"`);
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        let dest: string;
        try {
          dest = await realpath(cur);
        } catch {
          dest = path.resolve(path.dirname(cur), await readlink(cur));
        }
        if (!this.isAllowed(dest)) {
          throw new AppError('ACCESS_DENIED', `Symlink inside subtree escapes sandbox: "${cur}"`);
        }
      } else if (st.isDirectory()) {
        const entries = await readdir(cur);
        for (const name of entries) stack.push(path.join(cur, name));
      }
    }
  }
}

export const SENSITIVE_ENV_RE =
  /(^MCP_|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|CERT)/i;

export function assertSafeEnvName(name: string): void {
  if (SENSITIVE_ENV_RE.test(name)) {
    throw new AppError('ACCESS_DENIED', `Environment variable "${name}" is blocked for security`);
  }
}

function sha256(v: string): Buffer {
  return createHash('sha256').update(v).digest();
}

export interface AuthChecker {
  enabled: boolean;
  verify(authHeader: string | undefined, urlKeyParam: string | null): 'ok' | 'missing' | 'invalid';
}

export function createAuthChecker(apiKey?: string, urlApiKey?: string): AuthChecker {
  const bearerHash = apiKey ? sha256(apiKey) : undefined;
  const urlHash = urlApiKey ? sha256(urlApiKey) : undefined;
  const enabled = Boolean(bearerHash || urlHash);

  return {
    enabled,
    verify(authHeader, urlKeyParam) {
      if (!enabled) return 'ok';
      let bearerOk = false;
      if (authHeader && bearerHash) {
        const space = authHeader.indexOf(' ');
        if (space > 0 && authHeader.slice(0, space) === 'Bearer') {
          const token = authHeader.slice(space + 1).trim();
          if (token) bearerOk = timingSafeEqual(sha256(token), bearerHash);
        }
      }
      const queryOk = Boolean(urlHash && urlKeyParam && timingSafeEqual(sha256(urlKeyParam), urlHash));
      if (bearerOk || queryOk) return 'ok';
      if (authHeader || urlKeyParam !== null) return 'invalid';
      return 'missing';
    },
  };
}
