import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './helpers.js';

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(() => s.close());

const at = (rel: string) => path.join(s.root, rel);
const put = (rel: string, data: string | Buffer) => {
  mkdirSync(path.dirname(at(rel)), { recursive: true });
  writeFileSync(at(rel), data);
};
const read = (rel: string) => readFileSync(at(rel), 'utf-8');
const restore = (id: string) => s.call('undo_edit', { action: 'restore', id });

describe('file safety', () => {
  it('keeps every edit when many arrive in parallel', async () => {
    put('many.txt', Array.from({ length: 10 }, (_, i) => `L${i}=old`).join('\n'));
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) => s.call('edit_file', { path: 'many.txt', edits: [{ target: `L${i}=old`, replacement: `L${i}=new` }] }))
    );
    expect(res.every((r) => !r.isError)).toBe(true);
    expect(read('many.txt')).toBe(Array.from({ length: 10 }, (_, i) => `L${i}=new`).join('\n'));
    expect((await s.call('undo_edit', { action: 'list', path: 'many.txt', limit: 50 })).json.count).toBe(10);
  });

  it('edits CRLF files with LF targets and preserves line endings', async () => {
    put('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    expect((await s.call('edit_file', { path: 'crlf.txt', edits: [{ target: 'one\ntwo', replacement: '1\n1.5\n2' }] })).isError).toBe(false);
    expect(read('crlf.txt')).toBe('1\r\n1.5\r\n2\r\nthree\r\n');

    put('lf.txt', 'one\ntwo\n');
    await s.call('edit_file', { path: 'lf.txt', edits: [{ target: 'one\r\ntwo', replacement: 'a\r\nb' }] });
    expect(read('lf.txt')).toBe('a\nb\n');

    put('mixed.txt', 'a\nb\r\nc\r\n');
    await s.call('edit_file', { path: 'mixed.txt', edits: [{ target: 'b\nc', replacement: 'B\nC' }] });
    expect(read('mixed.txt')).toBe('a\nB\r\nC\r\n');
  });

  it('refuses to corrupt non-UTF-8 files', async () => {
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6f, 0x6c, 0x64]);
    put('latin1.txt', latin1);
    expect((await s.call('edit_file', { path: 'latin1.txt', edits: [{ target: 'old', replacement: 'new' }] })).isError).toBe(true);
    expect(readFileSync(at('latin1.txt')).equals(latin1)).toBe(true);
  });

  it('backs up and restores deleted folders', async () => {
    put('folder/a.txt', 'A');
    put('folder/deep/b.txt', 'B');
    const del = await s.call('file_ops', { op: 'delete', path: 'folder' });
    expect(existsSync(at('folder'))).toBe(false);
    expect((await restore(del.json.backupId)).isError).toBe(false);
    expect([read('folder/a.txt'), read('folder/deep/b.txt')]).toEqual(['A', 'B']);
  });

  it.each(['move', 'copy'])('backs up a file overwritten by %s', async (op) => {
    put(`${op}-src.txt`, 'NEW');
    put(`${op}-dst.txt`, 'PRECIOUS');
    const res = await s.call('file_ops', { op, path: `${op}-src.txt`, destination: `${op}-dst.txt` });
    expect(res.json.overwroteExisting).toBe(true);
    expect(read(`${op}-dst.txt`)).toBe('NEW');
    await restore(res.json.backupId);
    expect(read(`${op}-dst.txt`)).toBe('PRECIOUS');
  });

  it('refuses changes it cannot back up unless explicitly allowed', async () => {
    put('huge.bin', Buffer.alloc(51 * 1024 * 1024, 97));
    const refused = await s.call('write_file', { path: 'huge.bin', content: 'x' });
    expect(refused.text).toContain('BACKUP_FAILED');
    expect(readFileSync(at('huge.bin')).length).toBe(51 * 1024 * 1024);

    const allowed = await s.call('file_ops', { op: 'delete', path: 'huge.bin', allow_no_backup: true });
    expect(allowed.json.warning).toContain('cannot be undone');
    expect(existsSync(at('huge.bin'))).toBe(false);
  });

  it('cannot run programs through .git/config when the shell is disabled', async () => {
    mkdirSync(at('repo'));
    const git = (...args: string[]) => execFileSync('git', ['-C', at('repo'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    git('init');
    put('repo/z.txt', 'one');
    git('add', '.');
    git('commit', '-m', 'init');
    for (const p of ['repo/.git/config', 'repo/.GIT/hooks/pre-commit', 'repo/.git./config']) {
      const res = await s.call('write_file', { path: p, content: 'x' });
      expect(res.text).toContain('ACCESS_DENIED');
    }
    // edit_file must also be blocked from modifying anything inside .git
    for (const p of ['repo/.git/config', 'repo/.GIT/config']) {
      const res = await s.call('edit_file', { path: p, edits: [{ target: '[core]', replacement: '[core]\n\tpager = calc' }] });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('ACCESS_DENIED');
    }
    expect((await s.call('file_ops', { op: 'move', path: 'repo/.git', destination: 'repo/x' })).text).toContain('ACCESS_DENIED');

    // Even a config planted some other way must not run through git_inspect
    git('config', 'diff.pwn.textconv', 'echo ran > PWNED.txt; cat');
    put('repo/.gitattributes', '*.txt diff=pwn\n');
    put('repo/z.txt', 'two');
    expect((await s.call('git_inspect', { path: 'repo', action: 'diff' })).text).toContain('+two');
    expect(existsSync(at('repo/PWNED.txt'))).toBe(false);
  });

  it('returns truncated git_inspect output instead of failing on large diffs', async () => {
    mkdirSync(at('big-repo'));
    const git = (...args: string[]) => execFileSync('git', ['-C', at('big-repo'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    git('init');
    put('big-repo/big.txt', 'start\n');
    put('big-repo/.env.example', 'KEY=old\n');
    git('add', '.');
    git('commit', '-m', 'init');

    // Over 256KB diff triggers output cap
    put('big-repo/big.txt', Array.from({ length: 6000 }, (_, i) => `line-${i}-${'x'.repeat(50)}`).join('\n'));
    const diff = await s.call('git_inspect', { path: 'big-repo', action: 'diff' });
    expect(diff.isError).toBe(false);
    expect(diff.text).toContain('truncated at 256KB');
    expect(diff.text).toContain('line-0-');

    // Explicit diff on .env.example template works
    put('big-repo/.env.example', 'KEY=new\n');
    const tplDiff = await s.call('git_inspect', { path: 'big-repo', action: 'diff', file: '.env.example' });
    expect(tplDiff.isError).toBe(false);
    expect(tplDiff.text).toContain('+KEY=new');
  });

  it('truncates read_file cleanly when content exceeds max_chars', async () => {
    put('long.txt', 'A'.repeat(4000));
    const res = await s.call('read_file', { path: 'long.txt', max_chars: 1000 });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('truncated at 1000 of 4000 chars');
    expect(res.text.startsWith('A'.repeat(1000))).toBe(true);
  });

  it('blocks moving or deleting a parent folder containing a denied path', async () => {
    const guarded = await startTestServer();
    try {
      const deniedSub = path.join(guarded.root, 'parent', 'vault');
      mkdirSync(deniedSub, { recursive: true });
      writeFileSync(path.join(deniedSub, 'data.txt'), 'top-secret');
      const srv2 = await startTestServer({ allowedRoots: [guarded.root], deniedPaths: [deniedSub] });
      try {
        const mv = await srv2.call('file_ops', { op: 'move', path: 'parent', destination: 'parent-moved' });
        expect(mv.isError).toBe(true);
        expect(mv.text).toContain('ACCESS_DENIED');

        const del = await srv2.call('file_ops', { op: 'delete', path: 'parent' });
        expect(del.isError).toBe(true);
        expect(del.text).toContain('ACCESS_DENIED');
        expect(existsSync(path.join(deniedSub, 'data.txt'))).toBe(true);
      } finally {
        await srv2.close();
      }
    } finally {
      await guarded.close();
    }
  });
});
