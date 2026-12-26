import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/config.js';
import { startHttpServer } from '../src/http-server.js';
import { createServerBundle } from '../src/mcp-server.js';

/** Start a real stateless HTTP server on a temporary folder. */
export async function startTestServer(overrides: Partial<AppConfig> = {}) {
  const base = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'lmcp-reg-'));
  const root = path.join(base, 'ws');
  const undoDir = path.join(base, 'undo');
  mkdirSync(root);
  const config: AppConfig = {
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    noAuth: true,
    allowedRoots: [root],
    deniedPaths: [],
    enableShell: false,
    enableScreenshot: false,
    enableAgentMemory: false,
    blockSecretFiles: true,
    shellPoolSize: 0,
    commandTimeoutMs: 15_000,
    maxOutputBytes: 1_048_576,
    jsonResponse: true,
    stateless: true,
    sessionIdleTimeoutMs: 0,
    logRequests: false,
    ...overrides,
  };
  const bundle = createServerBundle(config, undoDir);
  const srv = await startHttpServer({ config, createMcpServer: bundle.createMcpServer });
  const port = (srv.address() as AddressInfo).port;
  let id = 0;

  const post = (name: string, args: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    });

  return {
    root,
    port,
    post,
    /** Call a tool; returns its text plus the parsed JSON when the text is JSON. */
    async call(name: string, args: unknown) {
      const { result } = (await (await post(name, args)).json()) as any;
      const text: string = result.content[0].text;
      let json: any;
      try { json = JSON.parse(text); } catch { /* plain text */ }
      return { isError: Boolean(result.isError), text, json };
    },
    async close() {
      bundle.dispose();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export type TestServer = Awaited<ReturnType<typeof startTestServer>>;
