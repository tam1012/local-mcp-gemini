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

  it('skips blocked secret files in ripgrep so allowed files are not starved, while keeping .env.example searchable', async () => {
    mkdirSync(path.join(root, 'crowd'), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(path.join(root, 'crowd', `${i}.pem`), 'x');
    writeFileSync(path.join(root, 'crowd', '.env'), 'SECRET=1\n');
    writeFileSync(path.join(root, 'crowd', 'ok.ts'), 'export const found = true;\n');
    writeFileSync(path.join(root, 'crowd', 'ok2.ts'), 'export const found2 = true;\n');
    writeFileSync(path.join(root, 'crowd', '.env.example'), 'SAMPLE=1\n');

    const res = await findFilesFast({ directory: path.join(root, 'crowd'), pattern: '*', maxDepth: 5, maxResults: 5 }, new PathGuard([root]));
    expect(res.files.map((f) => path.basename(f)).sort()).toEqual(['ok.ts', 'ok2.ts']);
    expect(res.truncated).toBe(false);

    // With includeIgnored (shows dotfiles), .env.example is returned while .env and 60 .pem files stay excluded
    const withHidden = await findFilesFast(
      { directory: path.join(root, 'crowd'), pattern: '*', maxDepth: 5, maxResults: 5, includeIgnored: true },
      new PathGuard([root])
    );
    expect(withHidden.files.map((f) => path.basename(f)).sort()).toEqual(['.env.example', 'ok.ts', 'ok2.ts']);
    expect(withHidden.truncated).toBe(false);

    // Accurate truncation when allowed files exceed maxResults
    const capped = await findFilesFast({ directory: path.join(root, 'crowd'), pattern: '*', maxDepth: 5, maxResults: 1 }, new PathGuard([root]));
    expect(capped.files).toHaveLength(1);
    expect(capped.truncated).toBe(true);
  });

  it('supports grep filesOnly mode without leaking denied files', async () => {
    const guard = new PathGuard([root], [secretEnv]);
    const res = await grepFast(
      { directory: root, pattern: 'NEEDLE_TOKEN', isRegex: false, caseSensitive: true, maxDepth: 5, maxResults: 50, contextLines: 0, includeIgnored: true, filesOnly: true },
      guard
    );
    expect(res.engine).toBe('ripgrep');
    expect(res.files?.some((f) => f.endsWith('app.ts'))).toBe(true);
    expect(res.files?.some((f) => f.endsWith('.env'))).toBe(false);
  });
});
