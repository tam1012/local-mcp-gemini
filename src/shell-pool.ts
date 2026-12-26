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
const MCP_SECRET_ENV_RE = /^MCP_(?:API_KEY|URL_API_KEY|.*(?:KEY|TOKEN|SECRET|PASSWORD))/i;

/** Strip server MCP auth secrets from environment inherited by child processes. */
function buildChildEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !MCP_SECRET_ENV_RE.test(k)) out[k] = v;
  }
  return out;
}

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

/** Quick heuristic: only clearly balanced quotes/braces may go to a warm worker. */
function looksBalanced(cmd: string): boolean {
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

/**
 * A warm worker receives its whole script as ONE line, so anything that can swallow the rest of
 * that line (comments, --%, trailing operators) or needs several lines goes to a fresh process.
 */
function fitsWarmWorker(cmd: string): boolean {
  const c = cmd.trim();
  return !/[\r\n#]/.test(c) && !c.includes('--%') && !/[`|&,]$/.test(c) && looksBalanced(c);
}

const PS_PROLOGUE = [
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
];

/**
 * Run `command` inside a block piped to Out-Default (so formatted tables are flushed before exit),
 * then exit with the native exit code, or 1 when the last statement failed.
 */
function wrapPowerShell(command: string, sep: string): string {
  return [
    '$global:LASTEXITCODE = 0; $script:__lmcp_ok = $true; . {',
    command,
    '; $script:__lmcp_ok = $?',
    '} | Out-Default; if ($global:LASTEXITCODE -is [int] -and $global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE } elseif (-not $script:__lmcp_ok) { exit 1 } else { exit 0 }',
  ].join(sep);
}

/** Collect output of a running child until it closes, enforcing the timeout and output cap. */
function collectChild(child: ChildProcess, timeoutMs: number, maxOutputBytes: number): Promise<ExecResult> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ stdout: '', stderr: '', exitCode: child.exitCode, timedOut: false, truncated: false });
  }
  return new Promise<ExecResult>((resolve) => {
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outSize = 0;
    let errSize = 0;
    let timedOut = false;
    let truncated = false;
    let spawnErr: string | undefined;
    let settled = false;
    let exitTimer: NodeJS.Timeout | undefined;

    const collect = (bufs: Buffer[], isOut: boolean) => (data: Buffer) => {
      if (settled) return;
      const cur = isOut ? outSize : errSize;
      const room = maxOutputBytes - cur;
      if (room > 0) bufs.push(room >= data.length ? data : data.subarray(0, room));
      if (isOut) outSize += data.length;
      else errSize += data.length;
      if ((isOut ? outSize : errSize) > maxOutputBytes && !truncated) {
        truncated = true;
        killProcessTree(child);
        setTimeout(() => finish(null), 2_000).unref();
      }
    };

    child.stdout!.on('data', collect(outChunks, true));
    child.stderr!.on('data', collect(errChunks, false));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      setTimeout(() => finish(null), 2_000).unref();
    }, timeoutMs);

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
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
    // A background program started by the command can keep the pipes open long after the command
    // itself finished; don't wait for it.
    child.on('exit', (code) => {
      exitTimer = setTimeout(() => finish(code), 1_000);
      exitTimer.unref();
    });
  });
}

const READY_MARK = '__LMCP_READY__';
const RUN_MARK = '__LMCP_RUN__';

/**
 * Antivirus-safe pre-started Windows PowerShell (plain `-Command -`, NO -EncodedCommand,
 * NO base64, NO -ExecutionPolicy Bypass). Each worker runs exactly one command and exits, so
 * commands never share state, never overlap, and stdin is closed: programs that read stdin
 * (ssh, node, python...) see end-of-file instead of hanging.
 */
class WarmPowerShellWorker {
  private readonly child: ChildProcess;
  ready = false;
  private dead = false;

  constructor(exe: string) {
    this.child = spawn(exe, ['-NoLogo', '-NoProfile', '-Command', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChildEnv(),
      windowsHide: true,
    });
    this.setRef(false);
    let initBuf = '';
    const onData = (chunk: Buffer) => {
      initBuf += chunk.toString('utf-8');
      if (!initBuf.includes(READY_MARK)) return;
      this.child.stdout!.off('data', onData);
      this.child.stdout!.pause();
      this.ready = true;
    };
    this.child.stdout!.on('data', onData);
    this.child.once('exit', () => { this.dead = true; });
    this.child.once('error', () => { this.dead = true; });
    this.child.stdin!.on('error', () => { this.dead = true; });
    this.child.stdin!.write(
      ['[Console]::InputEncoding = [System.Text.Encoding]::UTF8', ...PS_PROLOGUE, `[Console]::Out.WriteLine("${READY_MARK}")`].join('\r\n') + '\r\n'
    );
  }

  /** An idle worker must not keep the Node process alive. */
  private setRef(busy: boolean): void {
    for (const h of [this.child, this.child.stdin, this.child.stdout, this.child.stderr]) {
      const handle = h as unknown as { ref?: () => void; unref?: () => void } | null;
      if (busy) handle?.ref?.();
      else handle?.unref?.();
    }
  }

  get isAlive(): boolean {
    return !this.dead && this.child.exitCode === null && !this.child.killed;
  }

  /** Returns null when PowerShell never started the command (parse error / dead worker). */
  async run(command: string, cwd: string, timeoutMs: number, maxBytes: number): Promise<ExecResult | null> {
    if (!this.isAlive) return null;
    this.setRef(true);
    const done = collectChild(this.child, timeoutMs, maxBytes + READY_MARK.length + RUN_MARK.length);
    const cwdLit = `'${cwd.replace(/'/g, "''")}'`;
    try {
      this.child.stdin!.end(
        `[Console]::Out.Write("${RUN_MARK}"); [Environment]::CurrentDirectory = ${cwdLit}; Set-Location -LiteralPath ([Environment]::CurrentDirectory); ${wrapPowerShell(command.trim(), ' ')}\r\n`
      );
    } catch {
      this.dispose();
      return null;
    }
    const res = await done;
    const idx = res.stdout.indexOf(RUN_MARK);
    if (idx < 0) return res.timedOut || res.truncated ? res : null;
    return { ...res, stdout: res.stdout.slice(idx + RUN_MARK.length) };
  }

  dispose(): void {
    this.dead = true;
    killProcessTree(this.child);
  }
}

export class ShellExecutor {
  private readonly workers: WarmPowerShellWorker[] = [];
  private readonly psExe: string;
  private disposed = false;

  constructor(private readonly poolSize: number) {
    this.psExe = resolveWindowsPowerShell();
  }

  warmup(): void {
    if (!IS_WIN || this.poolSize <= 0 || this.disposed) return;
    this.prune();
    while (this.workers.length < this.poolSize) {
      this.workers.push(new WarmPowerShellWorker(this.psExe));
    }
  }

  private prune(): void {
    for (let i = this.workers.length - 1; i >= 0; i--) {
      if (!this.workers[i].isAlive) this.workers.splice(i, 1);
    }
  }

  /** Take a ready worker out of the pool (never shared) and start its replacement. */
  private takeWorker(): WarmPowerShellWorker | undefined {
    const idx = this.workers.findIndex((w) => w.isAlive && w.ready);
    const taken = idx >= 0 ? this.workers.splice(idx, 1)[0] : undefined;
    this.warmup();
    return taken;
  }

  async run(command: string, opts: ExecOptions): Promise<ExecResult> {
    const choice: ShellChoice = opts.shell ?? 'default';
    const effective: ShellChoice =
      choice === 'default' ? (IS_WIN ? 'powershell' : 'bash') : choice;

    // Fast path: hand simple one-line commands to a pre-started PowerShell. When none is ready
    // (parallel calls), or it could not parse the command, use a fresh process instead.
    if (IS_WIN && effective === 'powershell' && fitsWarmWorker(command)) {
      const res = await this.takeWorker()?.run(command, opts.cwd, opts.timeoutMs, opts.maxOutputBytes);
      if (res) return res;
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
        `${PS_PROLOGUE.join('; ')}; ${wrapPowerShell(command, '\n')}`,
      ];
    } else if (shell === 'pwsh') {
      file = IS_WIN ? 'pwsh.exe' : 'pwsh';
      args = [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `${PS_PROLOGUE.join('; ')}; ${wrapPowerShell(command, '\n')}`,
      ];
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
          env: buildChildEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: !IS_WIN,
        });
      } catch (err) {
        resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, truncated: false, error: (err as Error).message });
        return;
      }
      collectChild(child, timeoutMs, maxOutputBytes).then(resolve);
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.workers.splice(0)) w.dispose();
  }
}
