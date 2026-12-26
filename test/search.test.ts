import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFilesFast, grepFast } from '../src/search-engine.js';
import { PathGuard } from '../src/security.js';

let root: string;
let secretEnv: string;

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'lmcp-search-'));
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'app.ts'), 'export const greeting = "hello world";\n// NEEDLE_TOKEN\n');
  writeFileSync(path.join(root, 'README.md'), '# Docs\nNEEDLE_TOKEN here\n');
  writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), '// NEEDLE_TOKEN inside node_modules\n');
  secretEnv = path.join(root, '.env');
  writeFileSync(secretEnv, 'NEEDLE_TOKEN=supersecret\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('ripgrep search engine', () => {
  it('finds files quickly while skipping node_modules and denied paths', async () => {
    const guard = new PathGuard([root], [secretEnv]);
    const res = await findFilesFast({ directory: root, pattern: '*.ts', maxDepth: 5, maxResults: 50 }, guard);
    expect(res.engine).toBe('ripgrep');
    expect(res.files.some((f) => f.endsWith('app.ts'))).toBe(true);
    expect(res.files.some((f) => f.includes('node_modules'))).toBe(false);
    expect(res.files.some((f) => f.endsWith('.env'))).toBe(false);
  });

  it('greps content via ripgrep and never leaks denied files', async () => {
    const guard = new PathGuard([root], [secretEnv]);
    const res = await grepFast(
      { directory: root, pattern: 'NEEDLE_TOKEN', isRegex: false, caseSensitive: true, maxDepth: 5, maxResults: 50, contextLines: 1, includeIgnored: true },
      guard
    );
    expect(res.engine).toBe('ripgrep');
    expect(res.matches.some((m) => m.file.endsWith('app.ts'))).toBe(true);
    expect(res.matches.some((m) => m.file.endsWith('.env'))).toBe(false);
  });

  it('searches a single file and explains a wrong directory', async () => {
    const guard = new PathGuard([root]);
    const file = path.join(root, 'src', 'app.ts');
    const res = await grepFast(
      { directory: file, pattern: 'NEEDLE_TOKEN', isRegex: false, caseSensitive: true, maxDepth: 5, maxResults: 50, contextLines: 0 },
      guard
    );
    expect(res.matches.map((m) => m.line)).toEqual([2]);
    await expect(findFilesFast({ directory: file, pattern: '*', maxDepth: 5, maxResults: 5 }, guard)).rejects.toThrow('Not a directory');
  });

  it('skips build folders even when a file pattern is given', async () => {
    mkdirSync(path.join(root, 'dist'), { recursive: true });
    writeFileSync(path.join(root, 'dist', 'out.ts'), '// NEEDLE_TOKEN\n');
    const guard = new PathGuard([root]);
    const found = await findFilesFast({ directory: root, pattern: '*.ts', maxDepth: 5, maxResults: 50 }, guard);
    expect(found.files.map((f) => path.basename(f))).toEqual(['app.ts']);
    const hits = await grepFast(
      { directory: root, pattern: 'NEEDLE_TOKEN', isRegex: false, caseSensitive: true, filePattern: '*.ts', maxDepth: 5, maxResults: 50, contextLines: 0 },
      guard
    );
    expect(hits.matches.map((m) => path.basename(m.file))).toEqual(['app.ts']);
  });

  it('reports truncation when blocked files use up the result budget', async () => {
    mkdirSync(path.join(root, 'crowd'), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(path.join(root, 'crowd', `${i}.pem`), 'x');
    const res = await findFilesFast({ directory: path.join(root, 'crowd'), pattern: '*', maxDepth: 5, maxResults: 5 }, new PathGuard([root]));
    expect(res.files).toEqual([]);
    expect(res.truncated).toBe(true);
  });
});
