import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from './security.js';

export interface UndoEntry {
  id: string;
  path: string;
  operation: 'write_file' | 'edit_file' | 'delete' | 'copy' | 'move' | 'restore';
  /** Missing on entries written by versions <= 1.1.2 (always files). */
  kind?: 'file' | 'dir';
  existedBefore: boolean;
  bytes: number;
  timestamp: string;
  snapshotFile?: string;
}

export interface CaptureOptions {
  /** Continue without a backup when one cannot be made, instead of refusing. */
  allowNoBackup?: boolean;
  /** Entry that must survive history rotation (the one being restored). */
  keepId?: string;
}

const MB = 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 50 * MB;
const MAX_SNAPSHOT_FILES = 5_000;
const MAX_TOTAL_BYTES = 500 * MB;
const MAX_ENTRIES = 50;

function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** Total size of a folder, or null once it exceeds the snapshot limits. */
async function measureFolder(dir: string): Promise<number | null> {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of await readdir(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else bytes += (await lstat(full)).size;
      if (++files > MAX_SNAPSHOT_FILES || bytes > MAX_SNAPSHOT_BYTES) return null;
    }
  }
  return bytes;
}

export class UndoStore {
  private readonly dir: string;
  private readonly indexPath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(storeDir?: string) {
    this.dir = storeDir ?? path.join(os.homedir(), '.local-mcp-gemini', 'undo');
    this.indexPath = path.join(this.dir, 'index.json');
  }

  /**
   * Run one file change at a time. Parallel tool calls would otherwise read the same original
   * content and silently overwrite each other's result.
   */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Always read from disk: another server process (stdio + http) may share this store. */
  private async load(): Promise<UndoEntry[]> {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, 'utf-8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return []; // missing or corrupt index
    }
  }

  private async save(entries: UndoEntry[]): Promise<void> {
    const tmp = `${this.indexPath}.${randomBytes(3).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(entries, null, 2), 'utf-8');
    await rename(tmp, this.indexPath);
  }

  /**
   * Snapshot a file or folder before it is changed. Throws BACKUP_FAILED when that is impossible,
   * unless allowNoBackup is set. Returns null when nothing was backed up.
   */
  async captureBefore(
    filePath: string,
    operation: UndoEntry['operation'],
    opts: CaptureOptions = {}
  ): Promise<UndoEntry | null> {
    await mkdir(this.dir, { recursive: true });
    const id = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const entry: UndoEntry = {
      id,
      path: path.resolve(filePath),
      operation,
      kind: 'file',
      existedBefore: false,
      bytes: 0,
      timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };

    if (operation === 'delete' && (await lstat(filePath)).isSymbolicLink()) {
      return null; // only the link goes away, its target stays untouched
    }

    if (existsSync(filePath)) {
      const snapshot = path.join(this.dir, `${id}.bak`);
      try {
        const st = await stat(filePath);
        if (st.isDirectory()) {
          if (operation === 'write_file' || operation === 'edit_file') return null; // the write itself will fail
          const size = await measureFolder(filePath);
          if (size === null) throw new Error(`folder is larger than ${MAX_SNAPSHOT_BYTES / MB}MB or ${MAX_SNAPSHOT_FILES} items`);
          await cp(filePath, snapshot, { recursive: true, verbatimSymlinks: true });
          entry.kind = 'dir';
          entry.bytes = size;
        } else {
          if (st.size > MAX_SNAPSHOT_BYTES) throw new Error(`file is larger than ${MAX_SNAPSHOT_BYTES / MB}MB`);
          await writeFile(snapshot, await readFile(filePath));
          entry.bytes = st.size;
        }
        entry.existedBefore = true;
        entry.snapshotFile = `${id}.bak`;
      } catch (err) {
        await rm(snapshot, { recursive: true, force: true }).catch(() => {});
        if (opts.allowNoBackup) return null;
        throw new AppError(
          'BACKUP_FAILED',
          `Nothing was changed: could not back up "${filePath}" first (${(err as Error).message}). ` +
            'Ask the user, then retry with allow_no_backup=true if losing the current content is acceptable.'
        );
      }
    }

    const list = [entry, ...(await this.load())];
    let total = list.reduce((sum, e) => sum + e.bytes, 0);
    for (let i = list.length - 1; i > 0 && (list.length > MAX_ENTRIES || total > MAX_TOTAL_BYTES); i--) {
      const old = list[i];
      if (old.id === opts.keepId) continue;
      list.splice(i, 1);
      total -= old.bytes;
      if (old.snapshotFile) {
        await rm(path.join(this.dir, old.snapshotFile), { recursive: true, force: true }).catch(() => {});
      }
    }
    await this.save(list);
    return entry;
  }

  async list(limit = 15, filterPath?: string): Promise<UndoEntry[]> {
    const list = await this.load();
    const filtered = filterPath ? list.filter((e) => samePath(e.path, filterPath)) : list;
    return filtered.slice(0, Math.min(50, Math.max(1, limit)));
  }

  async getEntry(id?: string, filterPath?: string): Promise<UndoEntry | undefined> {
    const list = await this.load();
    if (id) return list.find((e) => e.id === id);
    if (filterPath) return list.find((e) => samePath(e.path, filterPath));
    return list[0];
  }

  /** Absolute snapshot path, or null when it is gone. */
  snapshotPath(entry: UndoEntry): string | null {
    if (!entry.existedBefore || !entry.snapshotFile) return null;
    const full = path.join(this.dir, entry.snapshotFile);
    return existsSync(full) ? full : null;
  }
}
