import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export type ShellChoice = 'default' | 'powershell' | 'pwsh' | 'cmd' | 'bash' | 'sh';

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  error?: string;
}

export interface ExecOptions {
  cwd: string;
  shell?: ShellChoice;
  timeoutMs: number;
  maxOutputBytes: number;
}

const IS_WIN = process.platform === 'win32';

function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    if (IS_WIN) {
      const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
      spawn(path.win32.join(sysRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

export function resolveWindowsPowerShell(): string {
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const full = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

/** Quick heuristic to avoid sending clearly unclosed quotes/braces into a persistent REPL. */
function looksBalancedForRepl(cmd: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let braces = 0;
  let parens = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") {
        if (cmd[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '`') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '{') braces++;
    else if (ch === '}') braces--;
    else if (ch === '(') parens++;
    else if (ch === ')') parens--;
    if (braces < 0 || parens < 0) return false;
  }
  return !inSingle && !inDouble && braces === 0 && parens === 0;
}

interface ActiveJob {
  id: string;
  outMark: string;
  errMark: string;
  outBuf: string;
  errBuf: string;
  outDone: boolean;
  errDone: boolean;
  exitCode: number;
  maxBytes: number;
  truncated: boolean;
  timedOut: boolean;
  timer?: NodeJS.Timeout;
  resolve: (res: ExecResult) => void;
}

/**
 * Clean, Antivirus-safe persistent Windows PowerShell REPL worker.
 * Launches plain `powershell.exe -NoLogo -NoProfile -Command -` (NO -EncodedCommand,
 * NO FromBase64String, NO -ExecutionPolicy Bypass), giving ~15-25ms command latency
 * instead of ~210-330ms cold starts.
 */
class PersistentPowerShellWorker {
  private child: ChildProcess;
  private ready = false;
  private readyPromise: Promise<void>;
  private active: ActiveJob | null = null;
  private dead = false;
  private initBuf = '';

  constructor(private readonly exe: string) {
    this.child = spawn(exe, ['-NoLogo', '-NoProfile', '-Command', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.unrefIdle();

    this.readyPromise = new Promise<void>((resolveReady) => {
      const onReadyData = (chunk: Buffer) => {
        if (this.ready) return;
        this.initBuf += chunk.toString('utf-8');
        const mark = '__LMCP_READY__';
        const idx = this.initBuf.indexOf(mark);
        if (idx >= 0) {
          this.ready = true;
          this.initBuf = '';
          this.child.stdout!.off('data', onReadyData);
          this.attachStreamHandlers();
          resolveReady();
        }
      };
      this.child.stdout!.on('data', onReadyData);
      this.child.once('exit', () => {
        this.dead = true;
        if (!this.ready) resolveReady();
      });
      this.child.once('error', () => {
        this.dead = true;
        if (!this.ready) resolveReady();
      });
    });

    this.child.stdin!.on('error', () => { this.dead = true; });
    this.child.stdin!.write(
      [
        "$ProgressPreference = 'SilentlyContinue'",
        '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '$OutputEncoding = [System.Text.Encoding]::UTF8',
        '[Console]::Out.WriteLine("__LMCP_READY__")',
      ].join('\r\n') + '\r\n'
    );
  }

  private unrefIdle(): void {
    for (const h of [this.child, this.child.stdin, this.child.stdout, this.child.stderr]) {
      (h as unknown as { unref?: () => void } | null)?.unref?.();
    }
  }

  private refBusy(): void {
    for (const h of [this.child, this.child.stdin, this.child.stdout, this.child.stderr]) {
      (h as unknown as { ref?: () => void } | null)?.ref?.();
    }
  }

  get isAlive(): boolean {
    return !this.dead && this.child.exitCode === null && !this.child.killed;
  }

  get isBusy(): boolean {
    return this.active !== null;
  }

  private attachStreamHandlers(): void {
    this.child.stdout!.on('data', (chunk: Buffer) => {
      const job = this.active;
      if (!job || job.outDone) return;
      job.outBuf += chunk.toString('utf-8');
      const idx = job.outBuf.indexOf(job.outMark);
      if (idx >= 0) {
        const after = job.outBuf.slice(idx + job.outMark.length);
        const nl = after.indexOf('\n');
        if (nl < 0) return; // wait for exit code line end
        const codeStr = after.slice(0, nl).trim();
        job.exitCode = /^\-?\d+$/.test(codeStr) ? Number(codeStr) : 0;
        job.outBuf = job.outBuf.slice(0, idx);
        if (Buffer.byteLength(job.outBuf, 'utf-8') > job.maxBytes) {
          job.outBuf = Buffer.from(job.outBuf, 'utf-8').subarray(0, job.maxBytes).toString('utf-8');
          job.truncated = true;
        }
        job.outDone = true;
        this.maybeFinishJob();
      } else if (Buffer.byteLength(job.outBuf, 'utf-8') > job.maxBytes) {
        job.truncated = true;
        this.abortJobAndKill();
      }
    });

    this.child.stderr!.on('data', (chunk: Buffer) => {
      const job = this.active;
      if (!job || job.errDone) return;
      job.errBuf += chunk.toString('utf-8');
      const idx = job.errBuf.indexOf(job.errMark);
      if (idx >= 0) {
        job.errBuf = job.errBuf.slice(0, idx);
        job.errDone = true;
        this.maybeFinishJob();
      } else if (Buffer.byteLength(job.errBuf, 'utf-8') > job.maxBytes) {
        job.truncated = true;
        this.abortJobAndKill();
      }
    });

    this.child.on('close', (code) => {
      this.dead = true;
      const job = this.active;
      if (job) {
        this.active = null;
        if (job.timer) clearTimeout(job.timer);
        const killed = job.timedOut || job.truncated;
        job.resolve({
          stdout: job.outBuf.replace(/\r\n/g, '\n'),
          stderr: job.errBuf.replace(/\r\n/g, '\n'),
          exitCode: killed ? null : (code ?? job.exitCode),
          timedOut: job.timedOut,
          truncated: job.truncated,
          error: job.truncated ? `Output exceeded ${job.maxBytes} bytes` : undefined,
        });
      }
    });
  }

  private maybeFinishJob(): void {
    const job = this.active;
    if (!job || !job.outDone || !job.errDone) return;
    this.active = null;
    if (job.timer) clearTimeout(job.timer);
    this.unrefIdle();
    job.resolve({
      stdout: job.outBuf.replace(/\r\n/g, '\n'),
      stderr: job.errBuf.replace(/\r\n/g, '\n'),
      exitCode: job.exitCode,
      timedOut: false,
      truncated: job.truncated,
    });
  }

  private abortJobAndKill(): void {
    this.dead = true;
    killProcessTree(this.child);
    // Fallback force resolve if child takes too long to close pipes
    const job = this.active;
    if (job) {
      setTimeout(() => {
        if (this.active === job) {
          this.active = null;
          if (job.timer) clearTimeout(job.timer);
          this.child.stdout?.destroy();
          this.child.stderr?.destroy();
          job.resolve({
            stdout: job.outBuf.replace(/\r\n/g, '\n'),
            stderr: job.errBuf.replace(/\r\n/g, '\n'),
            exitCode: null,
            timedOut: job.timedOut,
            truncated: job.truncated,
            error: job.truncated ? `Output exceeded ${job.maxBytes} bytes` : undefined,
          });
        }
      }, 800).unref();
    }
  }

  async run(command: string, cwd: string, timeoutMs: number, maxBytes: number): Promise<ExecResult> {
    await this.readyPromise;
    if (!this.isAlive) {
      return { stdout: '', stderr: '', exitCode: null, timedOut: false, truncated: false, error: 'PowerShell worker exited before ready' };
    }
    const id = randomBytes(6).toString('hex');
    const outMark = `__LMCP_OUT_${id}__:`;
    const errMark = `__LMCP_ERR_${id}__`;
    const cwdLit = `'${cwd.replace(/'/g, "''")}'`;

    this.refBusy();
    return new Promise<ExecResult>((resolve) => {
      const job: ActiveJob = {
        id,
        outMark,
        errMark,
        outBuf: '',
        errBuf: '',
        outDone: false,
        errDone: false,
        exitCode: 0,
        maxBytes,
        truncated: false,
        timedOut: false,
        resolve,
      };
      job.timer = setTimeout(() => {
        job.timedOut = true;
        this.abortJobAndKill();
      }, timeoutMs);
      this.active = job;

      const payload = [
        '$global:LASTEXITCODE = 0',
        '$Error.Clear()',
        `[Environment]::CurrentDirectory = ${cwdLit}`,
        'Set-Location -LiteralPath ([Environment]::CurrentDirectory)',
        command.replace(/\r?\n/g, '\r\n'),
        '$__lmcp_ok = $?',
        '$__lmcp_ec = if ($global:LASTEXITCODE -is [int] -and $global:LASTEXITCODE -ne 0) { $global:LASTEXITCODE } elseif (-not $__lmcp_ok) { 1 } else { 0 }',
        `[Console]::Error.WriteLine("${errMark}")`,
        `[Console]::Out.WriteLine("${outMark}$__lmcp_ec")`,
      ].join('\r\n') + '\r\n';

      try {
        this.child.stdin!.write(payload);
      } catch (err) {
        this.dead = true;
        this.active = null;
        if (job.timer) clearTimeout(job.timer);
        resolve({
          stdout: '',
          stderr: '',
          exitCode: null,
          timedOut: false,
          truncated: false,
          error: (err as Error).message,
        });
      }
    });
  }

  dispose(): void {
    this.dead = true;
    killProcessTree(this.child);
  }
}

export class ShellExecutor {
  private readonly workers: PersistentPowerShellWorker[] = [];
  private readonly psExe: string;

  constructor(private readonly poolSize: number) {
    this.psExe = resolveWindowsPowerShell();
  }

  warmup(): void {
    if (!IS_WIN || this.poolSize <= 0) return;
    this.prune();
    while (this.workers.length < this.poolSize) {
      this.workers.push(new PersistentPowerShellWorker(this.psExe));
    }
  }

  private prune(): void {
    for (let i = this.workers.length - 1; i >= 0; i--) {
      if (!this.workers[i].isAlive) this.workers.splice(i, 1);
    }
  }

  private acquireWorker(): PersistentPowerShellWorker | undefined {
    this.prune();
    const idle = this.workers.find((w) => w.isAlive && !w.isBusy);
    if (idle) return idle;
    if (this.poolSize > 0) {
      const created = new PersistentPowerShellWorker(this.psExe);
      this.workers.push(created);
      return created;
    }
    return undefined;
  }

  async run(command: string, opts: ExecOptions): Promise<ExecResult> {
    const choice: ShellChoice = opts.shell ?? 'default';
    const effective: ShellChoice =
      choice === 'default' ? (IS_WIN ? 'powershell' : 'bash') : choice;

    // Fast path: persistent Antivirus-safe PowerShell REPL on Windows
    if (IS_WIN && effective === 'powershell' && this.poolSize > 0 && looksBalancedForRepl(command)) {
      const worker = this.acquireWorker();
      if (worker) {
        const res = await worker.run(command, opts.cwd, opts.timeoutMs, opts.maxOutputBytes);
        // Keep pool topped up asynchronously after command completes
        if (!worker.isAlive) setImmediate(() => this.warmup());
        return res;
      }
    }

    return this.runCold(command, effective, opts);
  }

  private runCold(command: string, shell: ShellChoice, opts: ExecOptions): Promise<ExecResult> {
    let file: string;
    let args: string[];

    if (shell === 'powershell') {
      file = this.psExe;
      args = [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; ${command}`,
      ];
    } else if (shell === 'pwsh') {
      file = IS_WIN ? 'pwsh.exe' : 'pwsh';
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
    } else if (shell === 'cmd') {
      file = process.env.ComSpec ?? 'cmd.exe';
      args = ['/d', '/s', '/c', `chcp 65001 >nul & ${command}`];
    } else if (shell === 'bash') {
      file = IS_WIN ? 'bash.exe' : '/bin/bash';
      args = ['-c', command];
    } else {
      file = IS_WIN ? 'sh.exe' : '/bin/sh';
      args = ['-c', command];
    }

    return this.spawnProcess(file, args, opts.cwd, opts.timeoutMs, opts.maxOutputBytes);
  }

  spawnProcess(
    file: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    maxOutputBytes: number
  ): Promise<ExecResult> {
    return new Promise<ExecResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(file, args, {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: !IS_WIN,
        });
      } catch (err) {
        resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, truncated: false, error: (err as Error).message });
        return;
      }

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outSize = 0;
      let errSize = 0;
      let timedOut = false;
      let truncated = false;
      let spawnErr: string | undefined;
      let settled = false;

      const collect = (bufs: Buffer[], isOut: boolean) => (data: Buffer) => {
        const cur = isOut ? outSize : errSize;
        const room = maxOutputBytes - cur;
        if (room > 0) bufs.push(room >= data.length ? data : data.subarray(0, room));
        if (isOut) outSize += data.length;
        else errSize += data.length;
        if ((isOut ? outSize : errSize) > maxOutputBytes && !truncated) {
          truncated = true;
          killProcessTree(child);
        }
      };

      child.stdout!.on('data', collect(outChunks, true));
      child.stderr!.on('data', collect(errChunks, false));

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const killed = timedOut || truncated;
        resolve({
          stdout: Buffer.concat(outChunks).toString('utf-8').replace(/\r\n/g, '\n'),
          stderr: Buffer.concat(errChunks).toString('utf-8').replace(/\r\n/g, '\n'),
          exitCode: spawnErr || killed ? null : code,
          timedOut,
          truncated,
          error: spawnErr ?? (truncated ? `Output exceeded ${maxOutputBytes} bytes` : undefined),
        });
      };

      child.on('error', (err) => {
        spawnErr = err.message;
        finish(null);
      });
      child.on('close', finish);
    });
  }

  dispose(): void {
    for (const w of this.workers.splice(0)) w.dispose();
  }
}
