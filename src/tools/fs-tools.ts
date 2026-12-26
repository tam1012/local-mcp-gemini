import { isUtf8 } from 'node:buffer';
import { appendFile, cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AppError, type PathGuard, toErrorResult } from '../security.js';
import type { UndoEntry, UndoStore } from '../undo-store.js';

const MAX_READ_BYTES = 10 * 1024 * 1024;
const SKIP_TREE_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'coverage']);

function okText(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function okJson(data: unknown) {
  return okText(JSON.stringify(data));
}

function sliceLines(buf: Buffer, startLine?: number, endLine?: number): { text: string; totalLines: number; shown: [number, number] } {
  const full = buf.toString('utf-8');
  const lines = full.split(/\r?\n/);
  const totalLines = lines.length;
  const s = Math.max(1, startLine ?? 1);
  const e = Math.min(totalLines, endLine ?? totalLines);
  if (s > totalLines) return { text: '', totalLines, shown: [s, totalLines] };
  return { text: lines.slice(s - 1, e).join('\n'), totalLines, shown: [s, e] };
}

/** Tell the model explicitly when a change cannot be undone. */
function backupInfo(backup: UndoEntry | null) {
  return backup ? { backupId: backup.id } : { warning: 'No backup was saved; this change cannot be undone with undo_edit.' };
}

const toCrlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
const toLf = (s: string) => s.replace(/\r\n/g, '\n');

/**
 * Models send "\n" while Windows files often use "\r\n". Returns how to adapt an edit to the
 * file so multi-line targets match and the file keeps its own line endings.
 */
function lineEndingAdapter(text: string, target: string): (edit: string) => string {
  if (!text.includes('\r\n')) return toLf;
  if (!/(^|[^\r])\n/.test(text)) return toCrlf;
  // Mixed line endings: prefer an exact match, then try the Windows form
  return !text.includes(target) && text.includes(toCrlf(target)) ? toCrlf : (s) => s;
}

export function registerFsTools(server: McpServer, guard: PathGuard, undo: UndoStore): void {
  // 1. list_directory
  server.tool(
    'list_directory',
    'List files and folders inside an allowed directory with size, type, and modified timestamp.',
    {
      path: z.string().describe('Directory path (relative to first allowed root or absolute)'),
      show_hidden: z.boolean().optional().default(false).describe('Include dotfiles/hidden entries'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: dirInput, show_hidden }) => {
      try {
        const dir = await guard.resolveExisting(dirInput);
        const st = await stat(dir);
        if (!st.isDirectory()) throw new AppError('INVALID_ARGUMENT', `Not a directory: ${dir}`);
        const entries = await readdir(dir, { withFileTypes: true });
        const visible = entries.filter((e) => (show_hidden || !e.name.startsWith('.')) && guard.isAllowed(path.join(dir, e.name)));
        const items = await Promise.all(
          visible.map(async (e) => {
            const full = path.join(dir, e.name);
            try {
              const info = await lstat(full);
              return {
                name: e.name,
                type: info.isDirectory() ? 'dir' : info.isSymbolicLink() ? 'link' : 'file',
                size: info.isDirectory() ? undefined : info.size,
                modified: info.mtime.toISOString().replace(/\.\d{3}Z$/, 'Z'),
              };
            } catch {
              return { name: e.name, type: e.isDirectory() ? 'dir' : 'file' };
            }
          })
        );
        items.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
        return okJson({ path: dir, count: items.length, items });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 2. directory_tree
  server.tool(
    'directory_tree',
    'Show a compact recursive directory tree (skips node_modules/.git/dist by default).',
    {
      path: z.string().describe('Root directory path'),
      max_depth: z.number().int().min(1).max(10).optional().default(3),
      max_entries: z.number().int().min(10).max(2000).optional().default(300),
      include_ignored: z.boolean().optional().default(false),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: dirInput, max_depth, max_entries, include_ignored }) => {
      try {
        const root = await guard.resolveExisting(dirInput);
        const lines: string[] = [root];
        let count = 0;
        let truncated = false;

        async function walk(cur: string, depth: number, prefix: string): Promise<void> {
          if (depth > max_depth || truncated) return;
          let ents;
          try {
            ents = await readdir(cur, { withFileTypes: true });
          } catch {
            return;
          }
          const filtered = ents
            .filter((e) => {
              if (!include_ignored && SKIP_TREE_DIRS.has(e.name)) return false;
              return guard.isAllowed(path.join(cur, e.name));
            })
            .sort((a, b) => (a.isDirectory() ? 0 : 1) - (b.isDirectory() ? 0 : 1) || a.name.localeCompare(b.name));

          for (let i = 0; i < filtered.length; i++) {
            if (count >= max_entries) {
              truncated = true;
              return;
            }
            const e = filtered[i];
            const isLast = i === filtered.length - 1;
            const branch = isLast ? '└── ' : '├── ';
            lines.push(`${prefix}${branch}${e.name}${e.isDirectory() ? '/' : ''}`);
            count++;
            if (e.isDirectory() && !e.isSymbolicLink() && depth < max_depth) {
              await walk(path.join(cur, e.name), depth + 1, prefix + (isLast ? '    ' : '│   '));
            }
          }
        }

        await walk(root, 1, '');
        if (truncated) lines.push(`... (truncated at ${max_entries} entries)`);
        return okText(lines.join('\n'));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 3. read_file
  server.tool(
    'read_file',
    'Read a UTF-8 text file (entire file or a line range start_line..end_line, 1-indexed). Truncates very large reads at max_chars (default 200,000) to protect client context.',
    {
      path: z.string().describe('File path to read'),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
      max_chars: z.number().int().min(1000).max(2000000).optional().default(200000),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: fileInput, start_line, end_line, max_chars }) => {
      try {
        const file = await guard.resolveExisting(fileInput);
        const st = await stat(file);
        if (st.isDirectory()) throw new AppError('INVALID_ARGUMENT', `Path is a directory: ${file}`);
        if (st.size > MAX_READ_BYTES) {
          throw new AppError('INVALID_ARGUMENT', `File exceeds 10MB limit (${st.size} bytes)`);
        }
        const buf = await readFile(file);
        if (buf.subarray(0, 512).includes(0)) {
          throw new AppError('INVALID_ARGUMENT', `Binary file cannot be read as UTF-8 text: ${file}`);
        }
        if (start_line !== undefined || end_line !== undefined) {
          const sliced = sliceLines(buf, start_line, end_line);
          const header = `# ${file} (lines ${sliced.shown[0]}-${sliced.shown[1]} of ${sliced.totalLines})\n`;
          if (sliced.text.length > max_chars) {
            return okText(
              `${header}${sliced.text.slice(0, max_chars)}\n... [truncated at ${max_chars} chars; request a narrower start_line..end_line or increase max_chars]`
            );
          }
          return okText(`${header}${sliced.text}`);
        }
        const full = buf.toString('utf-8');
        if (full.length > max_chars) {
          return okText(
            `${full.slice(0, max_chars)}\n... [truncated at ${max_chars} of ${full.length} chars; use start_line/end_line or increase max_chars]`
          );
        }
        return okText(full);
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 4. read_files (batch parallel read — saves multiple round trips over Internet)
  server.tool(
    'read_files',
    'Read up to 20 text files in parallel in a single call to minimize latency.',
    {
      paths: z.array(z.string()).min(1).max(20).describe('List of file paths to read'),
      max_chars_per_file: z.number().int().min(200).max(200000).optional().default(50000),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ paths: inputs, max_chars_per_file }) => {
      const results = await Promise.all(
        inputs.map(async (input) => {
          try {
            const file = await guard.resolveExisting(input);
            const st = await stat(file);
            if (st.isDirectory()) return { path: input, error: 'Is a directory' };
            if (st.size > MAX_READ_BYTES) return { path: input, error: 'Exceeds 10MB limit' };
            const buf = await readFile(file);
            if (buf.subarray(0, 512).includes(0)) return { path: input, error: 'Binary file' };
            let text = buf.toString('utf-8');
            let truncated = false;
            if (text.length > max_chars_per_file) {
              text = text.slice(0, max_chars_per_file);
              truncated = true;
            }
            return { path: file, size: st.size, truncated, content: text };
          } catch (err) {
            return { path: input, error: (err as Error).message };
          }
        })
      );
      return okJson(results);
    }
  );

  // 5. write_file
  server.tool(
    'write_file',
    'Create or overwrite a UTF-8 text file (creates missing parent directories automatically).',
    {
      path: z.string().describe('Destination file path'),
      content: z.string().describe('Full text content to write'),
      append: z.boolean().optional().default(false).describe('Append to end instead of overwriting'),
      allow_no_backup: z.boolean().optional().default(false).describe('Continue even if no backup can be saved (over 50MB / 5000 items). Ask the user first.'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ path: fileInput, content, append, allow_no_backup }) => undo.runExclusive(async () => {
      try {
        const file = await guard.resolveForWrite(fileInput);
        const backup = await undo.captureBefore(file, 'write_file', { allowNoBackup: allow_no_backup });
        await mkdir(path.dirname(file), { recursive: true });
        await (append ? appendFile : writeFile)(file, content, 'utf-8');
        return okJson({ status: 'ok', path: file, bytes: Buffer.byteLength(content, 'utf-8'), append, ...backupInfo(backup) });
      } catch (err) {
        return toErrorResult(err);
      }
    })
  );

  // 6. edit_file (single or atomic multi-edit patch)
  server.tool(
    'edit_file',
    'Apply one or more exact search-and-replace edits to a text file atomically (all edits must match or none are applied).',
    {
      path: z.string().describe('File path to modify'),
      edits: z
        .array(
          z.object({
            target: z.string().min(1).describe('Exact existing text to replace'),
            replacement: z.string().describe('Replacement text (empty string to delete)'),
            replace_all: z.boolean().optional().default(false).describe('Replace every occurrence instead of requiring unique match'),
          })
        )
        .min(1)
        .max(50),
      allow_no_backup: z.boolean().optional().default(false).describe('Continue even if no backup can be saved (over 50MB / 5000 items). Ask the user first.'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ path: fileInput, edits, allow_no_backup }) => undo.runExclusive(async () => {
      try {
        const file = await guard.resolveExistingForWrite(fileInput);
        const buf = await readFile(file);
        if (!isUtf8(buf)) {
          throw new AppError('INVALID_ARGUMENT', `File is not UTF-8 text, editing it would corrupt it: ${file}`);
        }
        let text = buf.toString('utf-8');
        let totalReplacements = 0;

        for (let i = 0; i < edits.length; i++) {
          const { replace_all } = edits[i];
          const adapt = lineEndingAdapter(text, edits[i].target);
          const target = adapt(edits[i].target);
          const replacement = adapt(edits[i].replacement);
          const first = text.indexOf(target);
          if (first < 0) {
            throw new AppError('INVALID_ARGUMENT', `Edit #${i + 1}: target text not found in ${file}`);
          }
          if (replace_all) {
            const parts = text.split(target);
            totalReplacements += parts.length - 1;
            text = parts.join(replacement);
          } else {
            const second = text.indexOf(target, first + target.length);
            if (second >= 0) {
              throw new AppError(
                'INVALID_ARGUMENT',
                `Edit #${i + 1}: target matched multiple times in ${file}. Provide more context or set replace_all=true.`
              );
            }
            text = text.slice(0, first) + replacement + text.slice(first + target.length);
            totalReplacements++;
          }
        }

        const backup = await undo.captureBefore(file, 'edit_file', { allowNoBackup: allow_no_backup });
        await writeFile(file, text, 'utf-8');
        return okJson({ status: 'ok', path: file, replacements: totalReplacements, ...backupInfo(backup) });
      } catch (err) {
        return toErrorResult(err);
      }
    })
  );

  /** Back up a copy/move destination that is about to be overwritten. */
  async function backupExisting(dst: string, op: 'copy' | 'move', allowNoBackup: boolean) {
    if (!existsSync(dst)) return {};
    return { overwroteExisting: true, ...backupInfo(await undo.captureBefore(dst, op, { allowNoBackup })) };
  }

  // 7. file_ops (mkdir, copy, move, delete, stat, exists)
  server.tool(
    'file_ops',
    'Perform filesystem operations: exists, stat, mkdir, copy, move, or delete within allowed roots. Deleted or overwritten files and folders are backed up first (see undo_edit).',
    {
      op: z.enum(['exists', 'stat', 'mkdir', 'copy', 'move', 'delete']),
      path: z.string().describe('Primary target path'),
      destination: z.string().optional().describe('Destination path (required for copy/move)'),
      recursive: z.boolean().optional().default(true).describe('Allow recursive copy/delete'),
      allow_no_backup: z.boolean().optional().default(false).describe('Continue even if no backup can be saved (over 50MB / 5000 items). Ask the user first.'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ op, path: targetInput, destination, recursive, allow_no_backup }) => {
      // Read-only checks do not need to wait behind slow backups or copies
      if (op === 'exists' || op === 'stat') {
        try {
          if (op === 'exists') {
            try {
              const resolved = await guard.resolveExisting(targetInput);
              return okJson({ exists: true, path: resolved });
            } catch (err) {
              if (err instanceof AppError && err.code === 'ACCESS_DENIED') throw err;
              return okJson({ exists: false, path: guard.resolve(targetInput) });
            }
          }
          const resolved = await guard.resolveExisting(targetInput);
          const info = await lstat(resolved);
          return okJson({
            path: resolved,
            type: info.isDirectory() ? 'dir' : info.isSymbolicLink() ? 'link' : 'file',
            size: info.size,
            created: info.birthtime.toISOString(),
            modified: info.mtime.toISOString(),
          });
        } catch (err) {
          return toErrorResult(err);
        }
      }

      return undo.runExclusive(async () => {
        try {
          if (op === 'mkdir') {
            const dir = await guard.resolveForWrite(targetInput);
            await mkdir(dir, { recursive: true });
            return okJson({ status: 'ok', path: dir });
          }
          if (op === 'delete') {
            const target = await guard.resolveLinkLeaf(targetInput);
            if (guard.isRoot(target)) {
              throw new AppError('ACCESS_DENIED', 'Cannot delete an allowed root directory itself');
            }
            const targetStat = await lstat(target);
            if (
              !targetStat.isSymbolicLink() &&
              (guard.containsDeniedEntry(target) || guard.containsDeniedEntry(await realpath(target).catch(() => target)))
            ) {
              throw new AppError('ACCESS_DENIED', `Cannot delete "${targetInput}" because it contains a blocked path`);
            }
            const backup = await undo.captureBefore(target, 'delete', { allowNoBackup: allow_no_backup });
            await rm(target, { recursive, force: false });
            return okJson({ status: 'ok', deleted: target, ...backupInfo(backup) });
          }
          if (!destination?.trim()) {
            throw new AppError('INVALID_ARGUMENT', `destination is required for op="${op}"`);
          }
          if (op === 'copy') {
            const src = await guard.resolveExisting(targetInput);
            await guard.assertSubtreeSafe(src);
            const dst = await guard.resolveForWrite(destination);
            const overwritten = await backupExisting(dst, 'copy', allow_no_backup);
            await mkdir(path.dirname(dst), { recursive: true });
            await cp(src, dst, { recursive });
            return okJson({ status: 'ok', from: src, to: dst, ...overwritten });
          }
          // move
          const src = await guard.resolveLinkLeaf(targetInput);
          if (guard.isRoot(src)) {
            throw new AppError('ACCESS_DENIED', 'Cannot move an allowed root directory itself');
          }
          const srcStat = await lstat(src);
          if (
            !srcStat.isSymbolicLink() &&
            (guard.containsDeniedEntry(src) || guard.containsDeniedEntry(await realpath(src).catch(() => src)))
          ) {
            throw new AppError('ACCESS_DENIED', `Cannot move "${targetInput}" because it contains a blocked path`);
          }
          const dst = await guard.resolveForWrite(destination);
          const overwritten = await backupExisting(dst, 'move', allow_no_backup);
          await mkdir(path.dirname(dst), { recursive: true });
          try {
            await rename(src, dst);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
            if (!srcStat.isSymbolicLink()) await guard.assertSubtreeSafe(src);
            await cp(src, dst, { recursive: true, verbatimSymlinks: true });
            await rm(src, { recursive: true, force: false });
          }
          return okJson({ status: 'ok', from: src, to: dst, ...overwritten });
        } catch (err) {
          return toErrorResult(err);
        }
      });
    }
  );

  // 8. undo_edit (list & restore automatic pre-edit/pre-delete backups)
  server.tool(
    'undo_edit',
    'List or restore automatic backups saved before write_file, edit_file, delete, or a copy/move that overwrites (last 50 changes, files or folders up to 50MB each).',
    {
      action: z.enum(['list', 'restore']).default('list'),
      id: z.string().optional().describe('Specific backupId to restore (for action="restore")'),
      path: z.string().optional().describe('Optional file path to filter list or restore the latest backup for that file'),
      limit: z.number().int().min(1).max(50).optional().default(15),
      allow_no_backup: z.boolean().optional().default(false).describe('Continue even if no backup can be saved (over 50MB / 5000 items). Ask the user first.'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ action, id, path: pathInput, limit, allow_no_backup }) => undo.runExclusive(async () => {
      try {
        const resolvedFilter = pathInput?.trim() ? guard.resolve(pathInput) : undefined;

        if (action === 'list') {
          const entries = await undo.list(limit, resolvedFilter);
          return okJson({
            count: entries.length,
            backups: entries.map((e) => ({
              id: e.id,
              path: e.path,
              operation: e.operation,
              kind: e.kind ?? 'file',
              existedBefore: e.existedBefore,
              bytes: e.bytes,
              timestamp: e.timestamp,
            })),
          });
        }

        const entry = await undo.getEntry(id?.trim() || undefined, resolvedFilter);
        if (!entry) {
          throw new AppError('NOT_FOUND', 'No matching backup found to restore');
        }
        const safeTarget = await guard.resolveForWrite(entry.path);
        if (guard.isRoot(safeTarget)) {
          throw new AppError('ACCESS_DENIED', 'Cannot replace an allowed root directory itself');
        }
        const snap = entry.existedBefore ? undo.snapshotPath(entry) : null;
        if (entry.existedBefore && !snap) {
          throw new AppError('NOT_FOUND', `Snapshot file missing for backup ${entry.id}`);
        }
        const preRestoreBackup = await undo.captureBefore(safeTarget, 'restore', { allowNoBackup: allow_no_backup, keepId: entry.id });
        if (!entry.existedBefore) {
          await rm(safeTarget, { force: true });
          return okJson({
            status: 'restored',
            action: 'removed_newly_created_file',
            path: safeTarget,
            backupId: entry.id,
            preRestoreBackupId: preRestoreBackup?.id,
          });
        }
        await mkdir(path.dirname(safeTarget), { recursive: true });
        // Folders are replaced as a whole; a plain file keeps its identity unless a folder took its place
        const isDir = entry.kind === 'dir';
        if (isDir || (existsSync(safeTarget) && (await stat(safeTarget)).isDirectory())) {
          await rm(safeTarget, { recursive: true, force: true });
        }
        if (isDir) await cp(snap!, safeTarget, { recursive: true, verbatimSymlinks: true });
        else await writeFile(safeTarget, await readFile(snap!));
        return okJson({
          status: 'restored',
          path: safeTarget,
          bytes: entry.bytes,
          backupId: entry.id,
          preRestoreBackupId: preRestoreBackup?.id,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    })
  );
}
