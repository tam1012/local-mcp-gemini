import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { startHttpServer } from '../src/http-server.js';
import { createServerBundle } from '../src/mcp-server.js';

let tmp: string;
let repoDir: string;
let undoDir: string;
let baseUrl: string;
let closeAll: () => Promise<void>;
const KEY = 'test-v11-key-1234567890';

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'lmcp-v11-'));
  repoDir = path.join(tmp, 'sample-repo');
  undoDir = path.join(tmp, 'undo-store');
  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  mkdirSync(path.join(repoDir, 'sub'), { recursive: true });

  writeFileSync(path.join(repoDir, 'README.md'), '# Sample Repo\nDemo overview text.\n');
  writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'sample-repo', version: '0.1.0' }, null, 2));
  writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 1;\n');
  writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=do-not-expose\n');
  writeFileSync(path.join(repoDir, 'sub', '.env.local'), 'SUB_SECRET=v1\n');

  const git = (args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'ignore' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['add', 'README.md', 'package.json', 'src/index.ts', 'sub/.env.local']);
  git(['commit', '-m', 'Initial commit']);

  // Leave unstaged changes in both src/index.ts and tracked sub/.env.local
  writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 2;\n');
  writeFileSync(path.join(repoDir, 'sub', '.env.local'), 'SUB_SECRET=LEAKED_VALUE_999\n');

  const config: AppConfig = {
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    urlApiKey: KEY,
    noAuth: false,
    allowedRoots: [repoDir],
    deniedPaths: [path.join(repoDir, '.env')],
    enableShell: false, // proves git_inspect & project_overview work even when shell is disabled!
    enableScreenshot: false,
    enableAgentMemory: false,
    blockSecretFiles: true,
    shellPoolSize: 0,
    commandTimeoutMs: 15_000,
    maxOutputBytes: 65_536,
    jsonResponse: true,
    stateless: true,
    sessionIdleTimeoutMs: 60_000,
    logRequests: false,
  };

  const bundle = createServerBundle(config, undoDir);
  const srv = await startHttpServer({ config, createMcpServer: bundle.createMcpServer });
  const port = (srv.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  closeAll = async () => {
    bundle.dispose();
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
});

afterAll(async () => {
  await closeAll();
});

describe('v1.1 tools: project_overview, git_inspect, undo_edit', () => {
  it('provides 1-call overview, read-only git inspection, and full undo lifecycle', async () => {
    const mcpUrl = `${baseUrl}/mcp?key=${KEY}`;
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

    const init = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'v11-test', version: '1' } },
      }),
    });
    const sid = init.headers.get('mcp-session-id');

    let seq = 2;
    const call = async (name: string, args: unknown) => {
      const r = await fetch(mcpUrl, {
        method: 'POST',
        headers: sid ? { ...headers, 'mcp-session-id': sid } : headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await r.json()) as any;
    };

    // 1. project_overview
    const ovRes = await call('project_overview', { path: repoDir });
    expect(ovRes.result.isError).toBeFalsy();
    const ov = JSON.parse(ovRes.result.content[0].text);
    expect(ov.docs['README.md']).toContain('Sample Repo');
    expect(ov.docs['package.json']).toContain('sample-repo');
    expect(ov.docs['.env']).toBeUndefined();
    expect(ov.tree.some((l: string) => l.includes('.env'))).toBe(false);
    expect(ov.git.status).toContain('main');
    expect(ov.git.recentCommits[0]).toContain('Initial commit');

    // 2. git_inspect read-only operations + security
    const st = await call('git_inspect', { path: repoDir, action: 'status' });
    expect(st.result.content[0].text).toContain('src/index.ts');

    const diff = await call('git_inspect', { path: repoDir, action: 'diff' });
    expect(diff.result.content[0].text).toContain('-export const v = 1;');
    expect(diff.result.content[0].text).toContain('+export const v = 2;');
    expect(diff.result.content[0].text).not.toContain('LEAKED_VALUE_999');
    expect(diff.result.content[0].text).not.toContain('.env.local');

    const log = await call('git_inspect', { path: repoDir, action: 'log', limit: 5 });
    expect(log.result.content[0].text).toContain('Initial commit');

    // Reject option injection & denied .env
    const badRev = await call('git_inspect', { path: repoDir, action: 'show', rev: '--upload-pack=evil' });
    expect(badRev.result.isError).toBe(true);
    expect(badRev.result.content[0].text).toContain('INVALID_ARGUMENT');

    const badFile = await call('git_inspect', { path: repoDir, action: 'diff', file: '.env' });
    expect(badFile.result.isError).toBe(true);
    expect(badFile.result.content[0].text).toContain('ACCESS_DENIED');

    // 3. undo_edit for edit_file, delete, and newly created file
    const editRes = await call('edit_file', {
      path: 'src/index.ts',
      edits: [{ target: 'v = 2', replacement: 'v = 999' }],
    });
    const editInfo = JSON.parse(editRes.result.content[0].text);
    expect(editInfo.backupId).toBeTruthy();
    expect(readFileSync(path.join(repoDir, 'src', 'index.ts'), 'utf-8')).toContain('v = 999');

    const restoreEdit = await call('undo_edit', { action: 'restore', id: editInfo.backupId });
    expect(restoreEdit.result.isError).toBeFalsy();
    const restoreEditInfo = JSON.parse(restoreEdit.result.content[0].text);
    expect(restoreEditInfo.preRestoreBackupId).toBeTruthy();
    expect(readFileSync(path.join(repoDir, 'src', 'index.ts'), 'utf-8')).toContain('v = 2');

    // Undo the undo using preRestoreBackupId, then restore back to v = 2
    const redoEdit = await call('undo_edit', { action: 'restore', id: restoreEditInfo.preRestoreBackupId });
    expect(redoEdit.result.isError).toBeFalsy();
    expect(readFileSync(path.join(repoDir, 'src', 'index.ts'), 'utf-8')).toContain('v = 999');
    await call('undo_edit', { action: 'restore', id: editInfo.backupId });
    expect(readFileSync(path.join(repoDir, 'src', 'index.ts'), 'utf-8')).toContain('v = 2');

    // Delete file then restore it
    const delRes = await call('file_ops', { op: 'delete', path: 'src/index.ts' });
    const delInfo = JSON.parse(delRes.result.content[0].text);
    expect(existsSync(path.join(repoDir, 'src', 'index.ts'))).toBe(false);
    const restoreDel = await call('undo_edit', { action: 'restore', id: delInfo.backupId });
    expect(restoreDel.result.isError).toBeFalsy();
    expect(readFileSync(path.join(repoDir, 'src', 'index.ts'), 'utf-8')).toContain('v = 2');

    // Write brand-new file then undo removes it
    const newWrite = await call('write_file', { path: 'temp-new.txt', content: 'brand new' });
    const newInfo = JSON.parse(newWrite.result.content[0].text);
    expect(existsSync(path.join(repoDir, 'temp-new.txt'))).toBe(true);
    const undoNew = await call('undo_edit', { action: 'restore', id: newInfo.backupId });
    expect(undoNew.result.isError).toBeFalsy();
    expect(existsSync(path.join(repoDir, 'temp-new.txt'))).toBe(false);

    // List backups and verify missing snapshot file does NOT add a spurious restore entry
    const listedBefore = JSON.parse((await call('undo_edit', { action: 'list', limit: 50 })).result.content[0].text);
    expect(listedBefore.count).toBeGreaterThanOrEqual(3);
    const missingSnapBak = path.join(undoDir, `${editInfo.backupId}.bak`);
    rmSync(missingSnapBak, { force: true });
    const missingRestore = await call('undo_edit', { action: 'restore', id: editInfo.backupId });
    expect(missingRestore.result.isError).toBe(true);
    expect(missingRestore.result.content[0].text).toContain('NOT_FOUND');
    const listedAfter = JSON.parse((await call('undo_edit', { action: 'list', limit: 50 })).result.content[0].text);
    expect(listedAfter.count).toBe(listedBefore.count);

    await fetch(mcpUrl, { method: 'DELETE', headers: sid ? { 'mcp-session-id': sid } : {} });
  });
});
