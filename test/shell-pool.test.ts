import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ShellExecutor } from '../src/shell-pool.js';

let tmp: string;
let executor: ShellExecutor;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'lmcp-shell-'));
  executor = new ShellExecutor(process.platform === 'win32' ? 1 : 0);
  executor.warmup();
});

afterAll(async () => {
  executor.dispose();
  await new Promise((r) => setTimeout(r, 200));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe.skipIf(process.platform !== 'win32')('Persistent Windows PowerShell pool', () => {
  it('runs UTF-8 Vietnamese, cwd with 8.3 short paths, exit codes, and unbalanced syntax', async () => {
    const r1 = await executor.run('Write-Output "tiếng việt ✓"', { cwd: tmp, timeoutMs: 15_000, maxOutputBytes: 65536 });
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toContain('tiếng việt ✓');

    const r2 = await executor.run('(Get-Location).Path; [Environment]::CurrentDirectory', { cwd: tmp, timeoutMs: 15_000, maxOutputBytes: 65536 });
    const expected = realpathSync.native(tmp).toLowerCase();
    const lines = r2.stdout.trim().split(/\r?\n/).map((l) => l.toLowerCase());
    expect(lines).toEqual([expected, expected]);

    const r3 = await executor.run('cmd /c exit 3', { cwd: tmp, timeoutMs: 15_000, maxOutputBytes: 65536 });
    expect(r3.exitCode).toBe(3);

    const r4 = await executor.run('exit 7', { cwd: tmp, timeoutMs: 15_000, maxOutputBytes: 65536 });
    expect(r4.exitCode).toBe(7);

    // Worker should automatically recover after explicit exit
    const r5 = await executor.run('Write-Output recovered', { cwd: tmp, timeoutMs: 15_000, maxOutputBytes: 65536 });
    expect(r5.exitCode).toBe(0);
    expect(r5.stdout.trim()).toBe('recovered');

    // Unbalanced syntax falls back cleanly instead of hanging
    const r6 = await executor.run('if (', { cwd: tmp, timeoutMs: 15_000, maxOutputBytes: 65536 });
    expect(r6.exitCode).toBe(1);
  });

  it('kills timed out commands and truncates oversized output', async () => {
    const t = await executor.run('Start-Sleep -Seconds 20', { cwd: tmp, timeoutMs: 1_200, maxOutputBytes: 65536 });
    expect(t.timedOut).toBe(true);
    expect(t.exitCode).toBeNull();

    const trunc = await executor.run("[Console]::Out.Write('a' * 20000)", { cwd: tmp, timeoutMs: 10_000, maxOutputBytes: 2048 });
    expect(trunc.truncated).toBe(true);
  });

  it('supports cmd shell directly', async () => {
    const r = await executor.run('echo hello-cmd', { cwd: tmp, shell: 'cmd', timeoutMs: 10_000, maxOutputBytes: 65536 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('hello-cmd');
  });
});
