#!/usr/bin/env node
import module from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildConfig, HELP_TEXT, parseCli, resolveTransportMode, SERVER_VERSION } from './config.js';
import { createServerBundle } from './mcp-server.js';

// Enable Node V8 bytecode compile cache (Node >= 22.1) for faster startups
try {
  (module as unknown as { enableCompileCache?: () => unknown }).enableCompileCache?.();
} catch {
  // ignore if cache path is read-only
}

function loadEnvIfPresent(filePath: string): void {
  const loader = (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile;
  if (loader && existsSync(filePath)) loader(filePath);
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (cli.version) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  if (cli.envFile) {
    loadEnvIfPresent(resolve(cli.envFile));
  } else if (resolveTransportMode(cli, process.env) === 'http') {
    loadEnvIfPresent(resolve('.env'));
  }

  const config = buildConfig(cli, process.env);
  // Keep server auth keys out of process.env so child processes never inherit them
  delete process.env.MCP_API_KEY;
  delete process.env.MCP_URL_API_KEY;
  const bundle = createServerBundle(config);

  const shutdown = () => {
    bundle.dispose();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  if (config.transport === 'stdio') {
    const { startStdioServer } = await import('./stdio-server.js');
    await startStdioServer(bundle.createMcpServer());
    return;
  }

  const { startHttpServer } = await import('./http-server.js');
  await startHttpServer({ config, createMcpServer: bundle.createMcpServer });

  // Pre-start the PowerShell worker asynchronously after port is already listening
  if (config.enableShell && config.shellPoolSize > 0) {
    setTimeout(() => bundle.shell.warmup(), 500).unref();
  }
}

main().catch((err) => {
  console.error(`[fatal] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
