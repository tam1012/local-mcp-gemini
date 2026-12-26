#!/usr/bin/env node
/**
 * Unified lifecycle manager for local-mcp-gemini:
 *   start [--boot]     Start background server + enable Tailscale Funnel
 *   stop               Stop background server + disable Tailscale Funnel
 *   start-server       Start background server only
 *   stop-server        Stop background server only
 *   status             Show server + Funnel status
 *   logs               Tail server.log
 *   copy               Copy full https://<tailscale-host>/mcp?key=... to clipboard (masked on screen)
 *   enable-autostart   Register Windows Task Scheduler logon task
 *   disable-autostart  Remove Windows Task Scheduler logon task
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createReadStream, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, watchFile, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = join(ROOT, '.env');
const PID_FILE = join(ROOT, '.server.pid');
const LOG_FILE = join(ROOT, 'server.log');
const BOOT_LOG = join(ROOT, 'autostart.log');
const ENTRY = join(ROOT, 'dist', 'cli.js');
const TASK_NAME = 'LocalMcpGemini-AutoStart';

const action = process.argv[2];
const isBoot = process.argv.includes('--boot');

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_BOOT_LOG_BYTES = 2 * 1024 * 1024;

function rotateLogIfLarge(filePath, maxBytes) {
  try {
    if (existsSync(filePath) && statSync(filePath).size > maxBytes) {
      const archived = filePath.endsWith('.log') ? filePath.replace(/\.log$/, '.old.log') : `${filePath}.old`;
      renameSync(filePath, archived);
    }
  } catch { /* ignore if file is locked */ }
}

function log(msg) {
  console.log(msg);
  if (isBoot) {
    try {
      rotateLogIfLarge(BOOT_LOG, MAX_BOOT_LOG_BYTES);
      appendFileSync(BOOT_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf-8');
    } catch { /* ignore */ }
  }
}

function readEnv() {
  if (!existsSync(ENV_FILE)) return {};
  const out = {};
  for (const line of readFileSync(ENV_FILE, 'utf-8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

function readPid() {
  if (!existsSync(PID_FILE)) return undefined;
  const n = Number(readFileSync(PID_FILE, 'utf-8').trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Windows reuses PIDs after a reboot, so a live PID alone does not prove it is our server. */
function isOurServer(pid) {
  if (!isRunning(pid)) return false;
  const r = process.platform === 'win32'
    ? spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { encoding: 'utf-8', windowsHide: true, timeout: 15000 }
      )
    : spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8', timeout: 8000 });
  return (r.stdout || '').toLowerCase().includes(ENTRY.toLowerCase());
}

function findProjectPids(port) {
  const pids = new Set();
  const tracked = readPid();
  if (tracked && isOurServer(tracked)) pids.add(tracked);

  if (process.platform === 'win32') {
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
      ],
      { encoding: 'utf-8', windowsHide: true, timeout: 8000 }
    );
    const owner = Number((ps.stdout || '').trim());
    if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && isOurServer(owner)) pids.add(owner);
  }
  pids.delete(process.pid);
  return [...pids];
}

function startServerOnly() {
  const existing = readPid();
  if (existing && isOurServer(existing)) {
    log(`[OK] Server already running (PID: ${existing})`);
    return true;
  }
  if (!existsSync(ENTRY)) {
    log('[ERROR] dist/cli.js not found. Run `npm run build` first.');
    return false;
  }
  rotateLogIfLarge(LOG_FILE, MAX_LOG_BYTES);
  const fd = openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [ENTRY, '--http'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  child.unref();
  writeFileSync(PID_FILE, String(child.pid));
  log(`[OK] Server started in background (PID: ${child.pid}). Log: ${LOG_FILE}`);
  return true;
}

async function stopServerOnly(port) {
  const pids = findProjectPids(port);
  rmSync(PID_FILE, { force: true });
  if (!pids.length) {
    log('[INFO] No running server found.');
    return;
  }
  for (const pid of pids) {
    try { process.kill(pid); } catch { /* ignore */ }
    for (let i = 0; i < 30 && isRunning(pid); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isRunning(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  log(`[OK] Server stopped (PID: ${pids.join(', ')})`);
}

function findTailscale() {
  const bins = process.platform === 'win32'
    ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'tailscale']
    : ['tailscale'];
  for (const bin of bins) {
    const r = spawnSync(bin, ['version'], { encoding: 'utf-8', windowsHide: true });
    if (r.status === 0) return bin;
  }
  return null;
}

function getTailscaleStatus(tsBin) {
  const r = spawnSync(tsBin, ['status', '--json'], { encoding: 'utf-8', windowsHide: true, timeout: 8000 });
  if (r.status !== 0) return null;
  try {
    const data = JSON.parse(r.stdout);
    const dns = String(data?.Self?.DNSName ?? '').replace(/\.$/, '');
    const state = String(data?.BackendState ?? '');
    return { dns: dns || null, state };
  } catch {
    return null;
  }
}

async function waitTailscaleReady(tsBin, maxSeconds = 45) {
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    const st = getTailscaleStatus(tsBin);
    if (st?.dns && st.state === 'Running') return st.dns;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return getTailscaleStatus(tsBin)?.dns ?? null;
}

async function waitHealth(url, attempts = 25, delayMs = 400) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

function copyClipboard(text) {
  if (process.platform !== 'win32') return false;
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '$v = [Console]::In.ReadToEnd(); Set-Clipboard -Value $v'],
    { input: text, encoding: 'utf-8', windowsHide: true }
  );
  return r.status === 0;
}

const env = readEnv();
const port = Number(env.MCP_PORT || env.PORT || 8123);

switch (action) {
  case 'start-server': {
    if (!startServerOnly()) process.exit(1);
    break;
  }
  case 'stop-server': {
    await stopServerOnly(port);
    break;
  }
  case 'start': {
    log('=== START LOCAL-MCP-GEMINI + TAILSCALE FUNNEL ===');
    if (!startServerOnly()) process.exit(1);
    // Right after logon the disk is busy and Node can need well over 10 seconds to start
    const okLocal = await waitHealth(`http://127.0.0.1:${port}/health`, isBoot ? 225 : 50, 400);
    if (!okLocal) {
      log('[ERROR] Local server failed health check. Check server.log.');
      process.exit(1);
    }
    log(`[OK] Local health verified: http://127.0.0.1:${port}/health`);

    const ts = findTailscale();
    if (!ts) {
      log('[INFO] Tailscale not installed; server is running locally only.');
      break;
    }

    const host = isBoot ? await waitTailscaleReady(ts, 45) : getTailscaleStatus(ts)?.dns ?? null;
    let funnelOk = false;
    const tries = isBoot ? 4 : 1;
    for (let i = 1; i <= tries; i++) {
      const f = spawnSync(ts, ['funnel', '--bg', String(port)], { encoding: 'utf-8', windowsHide: true, timeout: 20000 });
      if (f.stdout?.trim()) log(f.stdout.trim());
      if (f.stderr?.trim()) log(f.stderr.trim());
      if (f.status === 0) { funnelOk = true; break; }
      if (i < tries) await new Promise((r) => setTimeout(r, 3000));
    }
    if (!funnelOk) {
      log('[WARN] Could not enable Tailscale Funnel automatically.');
      process.exit(1);
    }

    const finalHost = host || getTailscaleStatus(ts)?.dns;
    if (finalHost) {
      const okPub = await waitHealth(`https://${finalHost}/health`, 20, 1000);
      log(okPub
        ? `[OK] Public HTTPS endpoint ready: https://${finalHost}`
        : `[WARN] Funnel enabled for https://${finalHost} (waiting for TLS/DNS propagation).`);
    }
    break;
  }
  case 'stop': {
    log('=== STOP LOCAL-MCP-GEMINI + TAILSCALE FUNNEL ===');
    await stopServerOnly(port);
    const ts = findTailscale();
    if (ts) {
      const r = spawnSync(ts, ['funnel', '--https=443', 'off'], { encoding: 'utf-8', windowsHide: true });
      log(r.status === 0 ? '[OK] Tailscale Funnel disabled.' : `[WARN] Funnel disable output: ${(r.stderr || r.stdout || '').trim()}`);
    }
    break;
  }
  case 'status': {
    const pids = findProjectPids(port);
    console.log(pids.length ? `[RUNNING] Server PID: ${pids.join(', ')} (port ${port})` : '[STOPPED] Server is not running');
    const ts = findTailscale();
    if (ts) {
      const r = spawnSync(ts, ['funnel', 'status'], { encoding: 'utf-8', windowsHide: true });
      if (r.stdout?.trim()) console.log(r.stdout.trim());
    }
    break;
  }
  case 'logs': {
    if (!existsSync(LOG_FILE)) writeFileSync(LOG_FILE, '');
    let pos = 0;
    const pump = () => {
      const sz = statSync(LOG_FILE).size;
      if (sz < pos) pos = 0;
      if (sz > pos) {
        createReadStream(LOG_FILE, { start: pos, end: sz - 1 }).pipe(process.stdout, { end: false });
        pos = sz;
      }
    };
    pump();
    watchFile(LOG_FILE, { interval: 500 }, pump);
    break;
  }
  case 'copy': {
    const key = env.MCP_URL_API_KEY;
    if (!key) {
      console.error('[ERROR] MCP_URL_API_KEY not set in .env');
      process.exit(1);
    }
    const ts = findTailscale();
    const host = ts ? getTailscaleStatus(ts)?.dns : null;
    if (!host) {
      console.error('[ERROR] Could not read Tailscale hostname. Ensure Tailscale is running.');
      process.exit(1);
    }
    const full = `https://${host}/mcp?key=${key}`;
    if (!copyClipboard(full)) {
      console.error('[ERROR] Failed to copy to clipboard.');
      process.exit(1);
    }
    console.log('[OK] Copied full Gemini MCP URL (including key) to clipboard!');
    console.log(`Masked URL: https://${host}/mcp?key=********`);
    console.log('Open gemini.google.com -> Connectors -> + Custom -> press Ctrl+V.');
    break;
  }
  case 'enable-autostart': {
    if (process.platform !== 'win32') {
      console.error('Windows-only helper.');
      process.exit(1);
    }
    const vbs = join(ROOT, 'scripts', 'start-hidden.vbs');
    const psCmd = [
      `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '//B //NoLogo "${vbs}"' -WorkingDirectory '${ROOT.replace(/'/g, "''")}'`,
      `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
      `$trigger.Delay = 'PT15S'`,
      `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited`,
      `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)`,
      `Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Auto-start local-mcp-gemini and Tailscale Funnel on logon' -Force | Out-Null`,
    ].join('; ');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { encoding: 'utf-8', windowsHide: true });
    if (r.status === 0) {
      console.log(`[OK] Enabled Windows auto-start task: ${TASK_NAME} (15s delay after logon).`);
    } else {
      console.error('[ERROR] Failed to register auto-start task (try Run as Administrator):', (r.stderr || r.stdout || '').trim());
      process.exit(1);
    }
    break;
  }
  case 'disable-autostart': {
    if (process.platform !== 'win32') process.exit(0);
    const r = spawnSync('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F'], { encoding: 'utf-8', windowsHide: true });
    if (r.status === 0) {
      console.log(`[OK] Disabled auto-start task: ${TASK_NAME}`);
    } else {
      console.log(`[INFO] Task ${TASK_NAME} not found or already disabled.`);
    }
    break;
  }
  default:
    console.log('Usage: node scripts/control.mjs <start [--boot]|stop|start-server|stop-server|status|logs|copy|enable-autostart|disable-autostart>');
    process.exit(1);
}
