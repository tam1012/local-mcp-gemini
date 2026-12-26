import { readFile, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SERVER_NAME, SERVER_VERSION, type AppConfig } from '../config.js';
import { AppError, assertSafeEnvName, type PathGuard, toErrorResult } from '../security.js';
import type { ShellExecutor } from '../shell-pool.js';

function simpleLineDiff(aText: string, bText: string, aName: string, bName: string): string {
  if (aText === bText) return 'Files are identical.';
  const a = aText.split(/\r?\n/);
  const b = bText.split(/\r?\n/);
  const out: string[] = [`--- ${aName}`, `+++ ${bName}`];
  const max = Math.max(a.length, b.length);
  let changes = 0;
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) {
      out.push(`@@ line ${i + 1} @@`);
      if (a[i] !== undefined) out.push(`- ${a[i]}`);
      if (b[i] !== undefined) out.push(`+ ${b[i]}`);
      if (++changes >= 200) {
        out.push('... (diff truncated at 200 differing lines)');
        break;
      }
    }
  }
  return out.join('\n');
}

export function registerExecTools(
  server: McpServer,
  config: AppConfig,
  guard: PathGuard,
  shell: ShellExecutor
): void {
  const defaultCwd = guard.roots[0];
  const defaultShell = process.platform === 'win32' ? 'powershell' : 'bash';

  // 1. run_command
  server.tool(
    'run_command',
    `Execute a shell command on ${process.platform} (default shell: ${defaultShell}; default cwd: ${defaultCwd}). Each command runs in its own process: variables, environment changes and cd do not carry over.`,
    {
      command: z.string().min(1).describe('Command to execute'),
      cwd: z.string().optional().describe(`Working directory (defaults to ${defaultCwd})`),
      shell: z.enum(['default', 'powershell', 'pwsh', 'cmd', 'bash', 'sh']).optional().default('default'),
      timeout: z.number().int().min(1000).max(300000).optional(),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async ({ command, cwd, shell: shellChoice, timeout }) => {
      try {
        if (!config.enableShell) {
          throw new AppError('DISABLED', 'Shell execution is disabled (MCP_ENABLE_SHELL=false)');
        }
        const workDir = cwd ? await guard.resolveExisting(cwd) : defaultCwd;
        if (cwd && !(await stat(workDir)).isDirectory()) {
          throw new AppError('INVALID_ARGUMENT', `cwd is not a directory: ${workDir}`);
        }
        const res = await shell.run(command, {
          cwd: workDir,
          shell: shellChoice,
          timeoutMs: timeout ?? config.commandTimeoutMs,
          maxOutputBytes: config.maxOutputBytes,
        });

        const combined = [
          res.stdout,
          res.stderr ? (res.stdout ? `\n--- stderr ---\n${res.stderr}` : res.stderr) : '',
        ].join('');

        if (res.truncated) {
          return {
            content: [{ type: 'text', text: `${combined}\n[output truncated at ${config.maxOutputBytes} bytes]` }],
          };
        }
        if (res.exitCode === 0) {
          return { content: [{ type: 'text', text: combined || '(no output)' }] };
        }
        const reason = res.timedOut
          ? `Command timed out after ${timeout ?? config.commandTimeoutMs}ms`
          : res.exitCode !== null
            ? `Command exited with code ${res.exitCode}`
            : res.error || 'Command failed';
        return {
          content: [{ type: 'text', text: `Error [COMMAND_FAILED]: ${reason}${combined ? '\n' + combined : ''}` }],
          structuredContent: {
            error: { code: 'COMMAND_FAILED', message: reason, exitCode: res.exitCode, timedOut: res.timedOut },
          },
          isError: true,
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 2. system_info
  server.tool(
    'system_info',
    'Get host OS, CPU, memory, Node version, and server capabilities/allowed roots.',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            server: SERVER_NAME,
            version: SERVER_VERSION,
            platform: process.platform,
            arch: process.arch,
            release: os.release(),
            hostname: os.hostname(),
            cpus: os.cpus().length,
            totalMemMB: Math.round(os.totalmem() / 1048576),
            freeMemMB: Math.round(os.freemem() / 1048576),
            nodeVersion: process.version,
            defaultShell,
            allowedRoots: guard.roots,
            features: {
              shell: config.enableShell,
              shellPoolSize: config.shellPoolSize,
              screenshot: config.enableScreenshot,
              agentMemory: config.enableAgentMemory,
            },
          }),
        },
      ],
    })
  );

  // 3. get_env_var (strictly blocks secret/token/key variables)
  server.tool(
    'get_env_var',
    'Read a non-sensitive environment variable (secrets, keys, tokens, passwords, and MCP_* variables are always blocked).',
    { name: z.string().min(1) },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ name }) => {
      try {
        assertSafeEnvName(name);
        const value = process.env[name];
        return {
          content: [{ type: 'text', text: JSON.stringify({ name, exists: value !== undefined, value: value ?? null }) }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 4. disk_usage
  server.tool(
    'disk_usage',
    'Check free and total disk space for an allowed path.',
    { path: z.string().describe('Path inside allowed roots') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: input }) => {
      try {
        const resolved = await guard.resolveExisting(input);
        const fsInfo = await statfs(resolved);
        const totalGB = Number(((fsInfo.blocks * fsInfo.bsize) / 1073741824).toFixed(2));
        const freeGB = Number(((fsInfo.bavail * fsInfo.bsize) / 1073741824).toFixed(2));
        return {
          content: [{ type: 'text', text: JSON.stringify({ path: resolved, totalGB, freeGB, usedGB: Number((totalGB - freeGB).toFixed(2)) }) }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  // 5. diff_files
  server.tool(
    'diff_files',
    'Compare two text files and show line differences.',
    { file_a: z.string(), file_b: z.string() },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ file_a, file_b }) => {
      try {
        const [aPath, bPath] = await Promise.all([guard.resolveExisting(file_a), guard.resolveExisting(file_b)]);
        const [aText, bText] = await Promise.all([readFile(aPath, 'utf-8'), readFile(bPath, 'utf-8')]);
        return { content: [{ type: 'text', text: simpleLineDiff(aText, bText, aPath, bPath) }] };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
