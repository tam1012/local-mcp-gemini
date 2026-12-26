import { parseArgs } from 'node:util';
import os from 'node:os';
import path from 'node:path';

export type TransportMode = 'http' | 'stdio';

export interface AppConfig {
  transport: TransportMode;
  host: string;
  port: number;
  apiKey?: string;
  urlApiKey?: string;
  noAuth: boolean;
  allowedRoots: string[];
  deniedPaths: string[];
  enableShell: boolean;
  enableScreenshot: boolean;
  enableAgentMemory: boolean;
  blockSecretFiles: boolean;
  shellPoolSize: number;
  commandTimeoutMs: number;
  maxOutputBytes: number;
  jsonResponse: boolean;
  stateless: boolean;
  sessionIdleTimeoutMs: number;
  logRequests: boolean;
}

export const SERVER_NAME = 'local-mcp-gemini';
export const SERVER_VERSION = '1.1.3';

export const HELP_TEXT = `local-mcp-gemini v${SERVER_VERSION} — Fast local MCP server

Usage:
  local-mcp-gemini [options] [allowed-root ...]

Options:
  -t, --transport <http|stdio>   Transport mode (default: http)
  --http / --stdio               Shorthand transport flags
  -p, --port <n>                 HTTP port (default: 8123)
  --host <addr>                  Bind address (default: 127.0.0.1)
  --api-key <token>              Bearer auth token (env: MCP_API_KEY)
  --no-auth                      Disable auth (testing only)
  --root <dir>                   Allowed root directory (repeatable)
  --deny <path>                  Denied path (repeatable)
  --enable-shell                 Enable run_command (default: true for stdio, false for http)
  --disable-shell                Disable run_command
  --disable-screenshot           Disable screenshot
  --enable-agent-memory          Enable read-only cross-agent memory tool
  --shell-pool <n>               Pre-started PowerShell workers on Windows (default: 1, 0=off)
  --json-response                Return compact JSON instead of SSE (default: true)
  --sse-response                 Use SSE framing for Streamable HTTP POST responses
  --stateless / --stateful       Stateless HTTP (default: true when JSON response is on)
  --env-file <path>              Load environment variables from file
  -h, --help                     Show help
  -v, --version                  Show version
`;

function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v.trim() === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(v.trim().toLowerCase());
}

function parseIntOpt(v: string | undefined, fallback: number, min: number, name: string): number {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Invalid ${name}: "${v}" (expected integer >= ${min})`);
  }
  return n;
}

function splitPaths(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function normalizeUserPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  if (process.platform === 'win32') {
    const m = /^\/(?:mnt\/)?([a-zA-Z])(?:\/(.*))?$/.exec(trimmed);
    if (m) return `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}`;
  }
  return trimmed;
}

export interface ParsedCli {
  help?: boolean;
  version?: boolean;
  envFile?: string;
  transport?: string;
  http?: boolean;
  stdio?: boolean;
  port?: string;
  host?: string;
  apiKey?: string;
  noAuth?: boolean;
  roots: string[];
  denies: string[];
  enableShell?: boolean;
  disableShell?: boolean;
  disableScreenshot?: boolean;
  enableAgentMemory?: boolean;
  shellPool?: string;
  jsonResponse?: boolean;
  sseResponse?: boolean;
  stateless?: boolean;
  stateful?: boolean;
}

export function parseCli(argv: string[]): ParsedCli {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      'env-file': { type: 'string' },
      transport: { type: 'string', short: 't' },
      http: { type: 'boolean' },
      stdio: { type: 'boolean' },
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      'api-key': { type: 'string' },
      'no-auth': { type: 'boolean' },
      root: { type: 'string', multiple: true },
      deny: { type: 'string', multiple: true },
      'enable-shell': { type: 'boolean' },
      'disable-shell': { type: 'boolean' },
      'disable-screenshot': { type: 'boolean' },
      'enable-agent-memory': { type: 'boolean' },
      'shell-pool': { type: 'string' },
      'json-response': { type: 'boolean' },
      'sse-response': { type: 'boolean' },
      stateless: { type: 'boolean' },
      stateful: { type: 'boolean' },
    },
  });

  return {
    help: values.help,
    version: values.version,
    envFile: values['env-file'],
    transport: values.transport,
    http: values.http,
    stdio: values.stdio,
    port: values.port,
    host: values.host,
    apiKey: values['api-key'],
    noAuth: values['no-auth'],
    roots: [...(values.root ?? []), ...positionals],
    denies: [...(values.deny ?? [])],
    enableShell: values['enable-shell'],
    disableShell: values['disable-shell'],
    disableScreenshot: values['disable-screenshot'],
    enableAgentMemory: values['enable-agent-memory'],
    shellPool: values['shell-pool'],
    jsonResponse: values['json-response'],
    sseResponse: values['sse-response'],
    stateless: values.stateless,
    stateful: values.stateful,
  };
}

export function resolveTransportMode(cli: ParsedCli, env: NodeJS.ProcessEnv): TransportMode {
  if (cli.http && cli.stdio) throw new Error('--http and --stdio cannot be used together');
  const raw = cli.stdio ? 'stdio' : cli.http ? 'http' : (cli.transport ?? env.MCP_TRANSPORT ?? 'http');
  const norm = raw.trim().toLowerCase();
  if (norm === 'stdio') return 'stdio';
  if (norm === 'http' || norm === 'sse' || norm === 'streamable-http') return 'http';
  throw new Error(`Unsupported transport "${raw}"`);
}

export function buildConfig(cli: ParsedCli, env: NodeJS.ProcessEnv): AppConfig {
  const transport = resolveTransportMode(cli, env);
  const port = parseIntOpt(cli.port ?? env.MCP_PORT ?? env.PORT, 8123, 0, 'port');
  const host = (cli.host ?? env.MCP_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const noAuth = cli.noAuth ?? parseBool(env.MCP_NO_AUTH, false);

  const rawRoots = cli.roots.length ? cli.roots : splitPaths(env.MCP_ALLOWED_ROOTS);
  const resolvedRoots = (rawRoots.length ? rawRoots : [os.homedir()]).map((r) =>
    path.resolve(normalizeUserPath(r))
  );

  const rawDenies = [...splitPaths(env.MCP_DENY_PATHS), ...cli.denies];
  const resolvedDenies = rawDenies.map((d) => path.resolve(normalizeUserPath(d)));

  if (cli.enableShell && cli.disableShell) {
    throw new Error('--enable-shell and --disable-shell cannot be used together');
  }
  if (cli.stateless && cli.stateful) {
    throw new Error('--stateless and --stateful cannot be used together');
  }

  const jsonResponse = cli.sseResponse
    ? false
    : cli.jsonResponse
      ? true
      : parseBool(env.MCP_JSON_RESPONSE, true);

  const stateless = cli.stateful
    ? false
    : cli.stateless
      ? true
      : parseBool(env.MCP_STATELESS, jsonResponse);

  const enableShell = cli.disableShell
    ? false
    : cli.enableShell
      ? true
      : parseBool(env.MCP_ENABLE_SHELL, transport === 'stdio');

  return {
    transport,
    host,
    port,
    apiKey: noAuth ? undefined : (cli.apiKey ?? (env.MCP_API_KEY?.trim() || undefined)),
    urlApiKey: noAuth ? undefined : (env.MCP_URL_API_KEY?.trim() || undefined),
    noAuth,
    allowedRoots: [...new Set(resolvedRoots)],
    deniedPaths: [...new Set(resolvedDenies)],
    enableShell,
    enableScreenshot: cli.disableScreenshot ? false : parseBool(env.MCP_ENABLE_SCREENSHOT, true),
    enableAgentMemory: cli.enableAgentMemory ?? parseBool(env.MCP_ENABLE_AGENT_MEMORY, false),
    blockSecretFiles: parseBool(env.MCP_BLOCK_SECRET_FILES, true),
    shellPoolSize: parseIntOpt(
      cli.shellPool ?? env.MCP_SHELL_POOL_SIZE,
      process.platform === 'win32' ? 1 : 0,
      0,
      'shellPoolSize'
    ),
    commandTimeoutMs: parseIntOpt(env.MCP_COMMAND_TIMEOUT, 60_000, 1_000, 'commandTimeoutMs'),
    maxOutputBytes: parseIntOpt(env.MCP_MAX_OUTPUT, 1_048_576, 1_024, 'maxOutputBytes'),
    jsonResponse,
    stateless,
    sessionIdleTimeoutMs: parseIntOpt(env.MCP_SESSION_IDLE_TIMEOUT, 4 * 60 * 60_000, 0, 'sessionIdleTimeoutMs'),
    logRequests: parseBool(env.MCP_LOG_REQUESTS, true),
  };
}
