import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { queryAgentMemory } from '../memory-reader.js';
import { AppError, type PathGuard, toErrorResult } from '../security.js';

export function registerMemoryTools(server: McpServer, config: AppConfig, guard: PathGuard): void {
  if (!config.enableAgentMemory) return;

  const defaultCwd = guard.roots[0];

  server.tool(
    'agent_memory',
    'Fast native read-only lookup across prior project notes saved by local AI coding agents (Antigravity, Claude Code, ZCode, Codex, DSH). Automatically redacts secrets and blocks sensitive 2FA files. Modes: Map (list scopes), Search (keyword search, set all=true to scan all projects), New (recent notes), Read (read sanitized note by memory_path).',
    {
      mode: z.enum(['Map', 'Search', 'New', 'Read']),
      query: z.string().optional().describe('Keyword(s) for mode="Search"'),
      project_hint: z.string().optional().describe('Optional project name or folder path, e.g. "my-app"'),
      cwd: z.string().optional().describe('Working project folder path used for matching scopes'),
      stores: z.string().optional().describe('Comma-separated stores: antigravity,claude,zcode,codex,dsh,antigravity-legacy'),
      days: z.number().int().min(1).max(365).optional().default(14),
      max_results: z.number().int().min(1).max(100).optional().default(10),
      all: z.boolean().optional().default(false),
      memory_path: z.string().optional().describe('Exact path returned by Map/Search/New for mode="Read"'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ mode, query, project_hint, cwd, stores, days, max_results, all, memory_path }) => {
      try {
        if (mode === 'Search' && !query?.trim()) {
          throw new AppError('INVALID_ARGUMENT', 'query is required for mode="Search"');
        }
        if (mode === 'Read' && !memory_path?.trim()) {
          throw new AppError('INVALID_ARGUMENT', 'memory_path is required for mode="Read"');
        }
        const rows = await queryAgentMemory({
          mode,
          query,
          projectHint: project_hint,
          cwd: cwd?.trim() || defaultCwd,
          stores,
          days,
          maxResults: max_results,
          all,
          memoryPath: memory_path,
        });
        return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
