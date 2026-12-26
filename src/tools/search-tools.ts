import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { findFilesFast, grepFast } from '../search-engine.js';
import { type PathGuard, toErrorResult } from '../security.js';

export function registerSearchTools(server: McpServer, guard: PathGuard): void {
  server.tool(
    'find_files',
    'Fast file search powered by native ripgrep (skips node_modules/.git/dist by default).',
    {
      directory: z.string().describe('Root directory to search'),
      pattern: z.string().optional().default('*').describe('Filename glob pattern, e.g. "*.ts", "*.md", "*.{js,json}"'),
      max_depth: z.number().int().min(1).max(20).optional().default(10),
      max_results: z.number().int().min(1).max(500).optional().default(100),
      include_ignored: z.boolean().optional().default(false),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ directory, pattern, max_depth, max_results, include_ignored }) => {
      try {
        const res = await findFilesFast(
          { directory, pattern, maxDepth: max_depth, maxResults: max_results, includeIgnored: include_ignored },
          guard
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ count: res.files.length, truncated: res.truncated, timedOut: res.timedOut, engine: res.engine, files: res.files }),
            },
          ],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.tool(
    'grep',
    'Fast full-text or regex search inside files powered by native ripgrep.',
    {
      directory: z.string().describe('Directory (or single file) to search'),
      pattern: z.string().min(1).describe('Text or regex pattern to match'),
      is_regex: z.boolean().optional().default(false),
      case_sensitive: z.boolean().optional().default(true),
      file_pattern: z.string().optional().describe('Optional filename glob filter, e.g. "*.ts"'),
      max_depth: z.number().int().min(1).max(20).optional().default(10),
      max_results: z.number().int().min(1).max(500).optional().default(100),
      context_lines: z.number().int().min(0).max(5).optional().default(0),
      include_ignored: z.boolean().optional().default(false),
      files_only: z.boolean().optional().default(false).describe('Return only matching file paths (faster and more compact)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ directory, pattern, is_regex, case_sensitive, file_pattern, max_depth, max_results, context_lines, include_ignored, files_only }) => {
      try {
        const res = await grepFast(
          {
            directory,
            pattern,
            isRegex: is_regex,
            caseSensitive: case_sensitive,
            filePattern: file_pattern,
            maxDepth: max_depth,
            maxResults: max_results,
            contextLines: context_lines,
            includeIgnored: include_ignored,
            filesOnly: files_only,
          },
          guard
        );
        const payload = files_only
          ? { count: res.files?.length ?? 0, truncated: res.truncated, timedOut: res.timedOut, engine: res.engine, files: res.files ?? [] }
          : { count: res.matches.length, truncated: res.truncated, timedOut: res.timedOut, engine: res.engine, matches: res.matches };
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(payload),
            },
          ],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
