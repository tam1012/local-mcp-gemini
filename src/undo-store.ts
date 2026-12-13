import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface UndoEntry {
  id: string;
  path: string;
  operation: 'write_file' | 'edit_file' | 'delete' | 'restore';
  existedBefore: boolean;
  bytes: number;
  timestamp: string;
  snapshotFile?: string;
}

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 50;

export class UndoStore {
  private readonly dir: string;
  private readonly indexPath: string;
  private entries: UndoEntry[] | null = null;

  constructor(storeDir?: string) {
    this.dir = storeDir ?? path.join(os.homedir(), '.local-mcp-gemini', 'undo');
    this.indexPath = path.join(this.dir, 'index.json');
  }

  private async ensureLoaded(): Promise<UndoEntry[]> {
    if (this.entries !== null) return this.entries;
    await mkdir(this.dir, { recursive: true });
    if (existsSync(this.indexPath)) {
      try {
        const parsed = JSON.parse(await readFile(this.indexPath, 'utf-8'));
        if (Array.isArray(parsed)) {
          this.entries = parsed;
          return this.entries;
        }
      } catch {
        // corrupt index; reset cleanly
      }
    }
    this.entries = [];
    return this.entries;
  }

  private async saveIndex(): Promise<void> {
    if (!this.entries) return;
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.indexPath, JSON.stringify(this.entries, null, 2), 'utf-8');
  }

  /** Capture a snapshot of a file before write_file / edit_file / delete. */
  async captureBefore(
    filePath: string,
    operation: UndoEntry['operation']
  ): Promise<UndoEntry | null> {
    const list = await this.ensureLoaded();
    const id = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

    let existedBefore = false;
    let bytes = 0;
    let snapshotFile: string | undefined;

    if (existsSync(filePath)) {
      try {
        const st = await stat(filePath);
        if (!st.isFile()) return null; // only snapshot regular files
        if (st.size > MAX_SNAPSHOT_BYTES) return null;
        existedBefore = true;
        bytes = st.size;
        const buf = await readFile(filePath);
        snapshotFile = `${id}.bak`;
        await writeFile(path.join(this.dir, snapshotFile), buf);
      } catch {
        return null;
      }
    }

    const entry: UndoEntry = {
      id,
      path: path.resolve(filePath),
      operation,
      existedBefore,
      bytes,
      timestamp,
      snapshotFile,
    };

    list.unshift(entry);
    while (list.length > MAX_ENTRIES) {
      const dropped = list.pop();
      if (dropped?.snapshotFile) {
        await rm(path.join(this.dir, dropped.snapshotFile), { force: true }).catch(() => {});
      }
    }
    await this.saveIndex();
    return entry;
  }

  async list(limit = 15, filterPath?: string): Promise<UndoEntry[]> {
    const list = await this.ensureLoaded();
    const filtered = filterPath
      ? list.filter((e) => {
          const a = path.resolve(e.path);
          const b = path.resolve(filterPath);
          return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
        })
      : list;
    return filtered.slice(0, Math.min(50, Math.max(1, limit)));
  }

  async getEntry(id?: string, filterPath?: string): Promise<UndoEntry | undefined> {
    const list = await this.ensureLoaded();
    if (id) return list.find((e) => e.id === id);
    if (filterPath) {
      const target = path.resolve(filterPath);
      return list.find((e) =>
        process.platform === 'win32'
          ? path.resolve(e.path).toLowerCase() === target.toLowerCase()
          : path.resolve(e.path) === target
      );
    }
    return list[0];
  }

  async readSnapshot(entry: UndoEntry): Promise<Buffer | null> {
    if (!entry.existedBefore || !entry.snapshotFile) return null;
    const full = path.join(this.dir, entry.snapshotFile);
    if (!existsSync(full)) return null;
    return readFile(full);
  }
}
