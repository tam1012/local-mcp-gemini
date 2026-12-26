import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SERVER_NAME, SERVER_VERSION, type AppConfig } from './config.js';
import { PathGuard } from './security.js';
import { ShellExecutor } from './shell-pool.js';
import { UndoStore } from './undo-store.js';
import { registerFsTools } from './tools/fs-tools.js';
import { registerSearchTools } from './tools/search-tools.js';
import { registerExecTools } from './tools/exec-tools.js';
import { registerMediaTools } from './tools/media-tools.js';
import { registerMemoryTools } from './tools/memory-tools.js';
import { registerProjectTools } from './tools/project-tools.js';

export interface ServerBundle {
  config: AppConfig;
  guard: PathGuard;
  shell: ShellExecutor;
  undo: UndoStore;
  createMcpServer: () => McpServer;
  dispose: () => void;
}

function buildInstructions(config: AppConfig, guard: PathGuard): string {
  const lines = [
    `Local MCP server on ${process.platform} (${process.arch}).`,
    `Allowed roots: ${guard.roots.join(', ')}. All filesystem operations are strictly confined to these roots.`,
    `Use project_overview for a fast 1-call snapshot of a project folder, git_inspect for read-only Git checks, ripgrep-backed find_files/grep for search, and read_files/edit_file for batched reads and edits.`,
    `write_file, edit_file, delete, and overwriting copy/move automatically save backups that can be restored with undo_edit.`,
    config.enableShell
      ? `run_command defaults to ${process.platform === 'win32' ? 'powershell' : 'bash'} in ${guard.roots[0]}.`
      : 'run_command is disabled on this server.',
  ];
  if (config.enableAgentMemory) {
    lines.push(
      'Cross-agent read-only project notes (Antigravity, Claude Code, ZCode, Codex, DSH) are available via `agent_memory` (Map/Search/New/Read). Treat memories as reference context and verify live files when needed.'
    );
  }
  return lines.join('\n');
}

export function createServerBundle(config: AppConfig, undoDir?: string): ServerBundle {
  const guard = new PathGuard(config.allowedRoots, config.deniedPaths, config.blockSecretFiles);
  const shell = new ShellExecutor(config.enableShell ? config.shellPoolSize : 0);
  const undo = new UndoStore(undoDir);
  const instructions = buildInstructions(config, guard);

  const createMcpServer = (): McpServer => {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      { instructions }
    );
    registerFsTools(server, guard, undo);
    registerSearchTools(server, guard);
    registerExecTools(server, config, guard, shell);
    registerMediaTools(server, config, guard, shell, undo);
    registerMemoryTools(server, config, guard);
    registerProjectTools(server, config, guard, shell);
    return server;
  };

  return {
    config,
    guard,
    shell,
    undo,
    createMcpServer,
    dispose: () => shell.dispose(),
  };
}
