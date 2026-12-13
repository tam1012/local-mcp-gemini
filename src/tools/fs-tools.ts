import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AppError, type PathGuard, toErrorResult } from '../security.js';
import type { UndoStore } from '../undo-store.js';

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
    'Read a UTF-8 text file (entire file or a line range start_line..end_line, 1-indexed).',
    {
      path: z.string().describe('File path to read'),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: fileInput, start_line, end_line }) => {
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
          return okText(`# ${file} (lines ${sliced.shown[0]}-${sliced.shown[1]} of ${sliced.totalLines})\n${sliced.text}`);
        }
        return okText(buf.toString('utf-8'));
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
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ path: fileInput, content, append }) => {
      try {
        const file = await guard.resolveForWrite(fileInput);
        const backup = await undo.captureBefore(file, 'write_file');
        await mkdir(path.dirname(file), { recursive: true });
        if (append) {
          let existing = '';
          try { existing = await readFile(file, 'utf-8'); } catch { /* new file */ }
          await writeFile(file, existing + content, 'utf-8');
        } else {
          await writeFile(file, content, 'utf-8');
        }
        return okJson({ status: 'ok', path: file, bytes: Buffer.byteLength(content, 'utf-8'), append, backupId: backup?.id });
      } catch (err) {
        return toErrorResult(err);
      }
    }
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
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ path: fileInput, edits }) => {
      try {
        const file = await guard.resolveExisting(fileInput);
        let text = await readFile(file, 'utf-8');
        let totalReplacements = 0;

        for (let i = 0; i < edits.length; i++) {
          const { target, replacement, replace_all } = edits[i];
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

        const backup = await undo.captureBefore(file, 'edit_file');
        await writeFile(file, text, 'utf-8');
        return okJson({ status: 'ok', path: file, replacements: totalReplacements, backupId: backup?.id });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 7. file_ops (mkdir, copy, move, delete, stat, exists)
  server.tool(
    'file_ops',
    'Perform filesystem operations: exists, stat, mkdir, copy, move, or delete within allowed roots.',
    {
      op: z.enum(['exists', 'stat', 'mkdir', 'copy', 'move', 'delete']),
      path: z.string().describe('Primary target path'),
      destination: z.string().optional().describe('Destination path (required for copy/move)'),
      recursive: z.boolean().optional().default(true).describe('Allow recursive copy/delete'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ op, path: targetInput, destination, recursive }) => {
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
        if (op === 'stat') {
          const resolved = await guard.resolveExisting(targetInput);
          const info = await lstat(resolved);
          return okJson({
            path: resolved,
            type: info.isDirectory() ? 'dir' : info.isSymbolicLink() ? 'link' : 'file',
            size: info.size,
            created: info.birthtime.toISOString(),
            modified: info.mtime.toISOString(),
          });
        }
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
          const backup = await undo.captureBefore(target, 'delete');
          await rm(target, { recursive, force: false });
          return okJson({ status: 'ok', deleted: target, backupId: backup?.id });
        }
        if (!destination?.trim()) {
          throw new AppError('INVALID_ARGUMENT', `destination is required for op="${op}"`);
        }
        if (op === 'copy') {
          const src = await guard.resolveExisting(targetInput);
          await guard.assertSubtreeSafe(src);
          const dst = await guard.resolveForWrite(destination);
          await mkdir(path.dirname(dst), { recursive: true });
          await cp(src, dst, { recursive });
          return okJson({ status: 'ok', from: src, to: dst });
        }
        // move
        const src = await guard.resolveLinkLeaf(targetInput);
        if (guard.isRoot(src)) {
          throw new AppError('ACCESS_DENIED', 'Cannot move an allowed root directory itself');
        }
        const dst = await guard.resolveForWrite(destination);
        await mkdir(path.dirname(dst), { recursive: true });
        await rename(src, dst);
        return okJson({ status: 'ok', from: src, to: dst });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 8. undo_edit (list & restore automatic pre-edit/pre-delete backups)
  server.tool(
    'undo_edit',
    'List or restore automatic backups saved before write_file, edit_file, or file delete operations (last 50 file changes up to 5MB each).',
    {
      action: z.enum(['list', 'restore']).default('list'),
      id: z.string().optional().describe('Specific backupId to restore (for action="restore")'),
      path: z.string().optional().describe('Optional file path to filter list or restore the latest backup for that file'),
      limit: z.number().int().min(1).max(50).optional().default(15),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async ({ action, id, path: pathInput, limit }) => {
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
        const snap = entry.existedBefore ? await undo.readSnapshot(entry) : null;
        if (entry.existedBefore && !snap) {
          throw new AppError('NOT_FOUND', `Snapshot file missing for backup ${entry.id}`);
        }
        const preRestoreBackup = await undo.captureBefore(safeTarget, 'restore');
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
        await writeFile(safeTarget, snap!);
        return okJson({
          status: 'restored',
          path: safeTarget,
          bytes: snap!.length,
          backupId: entry.id,
          preRestoreBackupId: preRestoreBackup?.id,
        });
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
