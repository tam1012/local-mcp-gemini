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
});
