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

  const opts = (extra = {}) => ({ cwd: tmp, timeoutMs: 10_000, maxOutputBytes: 1_048_576, ...extra });

  it('answers every command when several run at once', async () => {
    const res = await Promise.all(['AAA', 'BBB', 'CCC'].map((w) => executor.run(`Write-Output ${w}`, opts())));
    expect(res.map((r) => r.stdout.trim())).toEqual(['AAA', 'BBB', 'CCC']);
    expect(res.every((r) => r.exitCode === 0 && r.stderr === '')).toBe(true);
  });

  it('runs multi-line blocks and here-strings', async () => {
    const res = await Promise.all([
      executor.run('if ($false) {\n  "a"\n}\nelse {\n\n  "b"\n}', opts()),
      executor.run('foreach ($i in 1..2) {\n  "i=$i" # comment\n}\n"done"', opts()),
      executor.run('@"\nhere "quoted" text\n"@', opts()),
    ]);
    expect(res.map((r) => r.stdout.trim())).toEqual(['b', 'i=1\ni=2\ndone', 'here "quoted" text']);
  });

  /** Wait until a pre-started worker is ready, so the fast path is really exercised. */
  const warm = async () => {
    const pool = executor as unknown as { workers: Array<{ ready: boolean }>; warmup(): void };
    pool.warmup();
    await expect.poll(() => pool.workers.some((w) => w.ready), { timeout: 8_000 }).toBe(true);
  };

  it('gives programs that read stdin an end-of-file instead of hanging', async () => {
    await warm();
    const r = await executor.run(`node -e "process.stdin.on('data',()=>{});process.stdin.on('end',()=>console.log('EOF'))"`, opts());
    expect(r.stdout.trim()).toBe('EOF');
  });

  it('keeps table output and does not leak state between commands', async () => {
    await warm();
    const table = await executor.run('$leak = 5; $env:LEAK = "1"; Get-Item . | Select-Object Name, Attributes', opts());
    expect(table.stdout).toContain(path.basename(tmp));
    await warm();
    expect((await executor.run('"[$leak$env:LEAK]"', opts())).stdout.trim()).toBe('[]');
  });

  it.each([
    ['throw "x"', 1],
    ['Get-Item C:\\does-not-exist', 1],
    ['if (1)', 1],
    ['cmd /c exit 5', 5],
    ['cmd /c exit 5\n', 5],
    ['Write-Output "a" # note', 0],
  ])('reports the right exit code for %j', async (cmd, code) => {
    await warm();
    expect((await executor.run(cmd, opts())).exitCode).toBe(code);
  });

  it('returns promptly when a command leaves a background program running', async () => {
    const started = Date.now();
    const r = await executor.run('Start-Process -NoNewWindow node -ArgumentList "-e","setTimeout(()=>{},9000)"; "started"', opts({ timeoutMs: 20_000, cwd: os.tmpdir() }));
    expect(r.stdout.trim()).toBe('started');
    expect(Date.now() - started).toBeLessThan(7_000);
  });

  it('supports cmd shell directly', async () => {
    const r = await executor.run('echo hello-cmd', { cwd: tmp, shell: 'cmd', timeoutMs: 10_000, maxOutputBytes: 65536 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('hello-cmd');
  });

  it('strips MCP auth secrets from child process environments', async () => {
    const prevApi = process.env.MCP_API_KEY;
    const prevUrl = process.env.MCP_URL_API_KEY;
    process.env.MCP_API_KEY = 'super-secret-bearer-key';
    process.env.MCP_URL_API_KEY = 'super-secret-url-key';
    const freshExec = new ShellExecutor(1);
    freshExec.warmup();
    try {
      const rWarm = await freshExec.run('Write-Output "[$env:MCP_API_KEY|$env:MCP_URL_API_KEY]"', opts());
      expect(rWarm.stdout.trim()).toBe('[|]');
      const rCold = await freshExec.run(
        'if defined MCP_API_KEY (echo LEAK_API) else (if defined MCP_URL_API_KEY (echo LEAK_URL) else (echo CLEAN))',
        opts({ shell: 'cmd' })
      );
      expect(rCold.stdout.trim()).toBe('CLEAN');
    } finally {
      freshExec.dispose();
      if (prevApi === undefined) delete process.env.MCP_API_KEY;
      else process.env.MCP_API_KEY = prevApi;
      if (prevUrl === undefined) delete process.env.MCP_URL_API_KEY;
      else process.env.MCP_URL_API_KEY = prevUrl;
    }
  });
});
