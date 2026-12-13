import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { startHttpServer } from '../src/http-server.js';
import { createServerBundle } from '../src/mcp-server.js';

let root: string;
let baseUrl: string;
let closeAll: () => Promise<void>;
const URL_KEY = 'test-url-key-9876543210';

beforeAll(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'lmcp-e2e-'));
  writeFileSync(path.join(root, 'a.txt'), 'line1\nline2\nline3\n');
  writeFileSync(path.join(root, 'b.txt'), 'hello beta\n');
  writeFileSync(path.join(root, '.env'), 'MCP_URL_API_KEY=secret\n');

  const config: AppConfig = {
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    apiKey: 'test-bearer-123456',
    urlApiKey: URL_KEY,
    noAuth: false,
    allowedRoots: [root],
    deniedPaths: [path.join(root, '.env')],
    enableShell: true,
    enableScreenshot: false,
    enableAgentMemory: true,
    blockSecretFiles: true,
    shellPoolSize: process.platform === 'win32' ? 1 : 0,
    commandTimeoutMs: 15_000,
    maxOutputBytes: 65_536,
    jsonResponse: true,
    stateless: false,
    sessionIdleTimeoutMs: 60_000,
    logRequests: false,
  };

  const bundle = createServerBundle(config, path.join(root, '.test-undo'));
  const srv = await startHttpServer({ config, createMcpServer: bundle.createMcpServer });
  const port = (srv.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  closeAll = async () => {
    bundle.dispose();
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  };
});

afterAll(async () => {
  await closeAll();
});

describe('HTTP MCP server end-to-end', () => {
  it('enforces auth and serves full MCP JSON-RPC workflow', async () => {
    const h = await fetch(`${baseUrl}/health`);
    expect(h.status).toBe(200);
    expect((await h.json()).status).toBe('ok');

    expect((await fetch(`${baseUrl}/mcp`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/mcp?key=wrong`, { method: 'POST', body: '{}' })).status).toBe(403);

    const mcpUrl = `${baseUrl}/mcp?key=${URL_KEY}`;
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

    const initRes = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get('mcp-session-id')!;
    expect(sid).toBeTruthy();

    const rpc = async (id: number, method: string, params: unknown) => {
      const r = await fetch(mcpUrl, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return r.json() as Promise<any>;
    };

    const list = await rpc(2, 'tools/list', {});
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toContain('read_files');
    expect(names).toContain('edit_file');
    expect(names).toContain('grep');
    expect(names).toContain('agent_memory');

    // Batch read
    const batch = await rpc(3, 'tools/call', { name: 'read_files', arguments: { paths: ['a.txt', 'b.txt'] } });
    const parsedBatch = JSON.parse(batch.result.content[0].text);
    expect(parsedBatch).toHaveLength(2);
    expect(parsedBatch[0].content).toContain('line2');

    // Atomic multi-edit
    const edit = await rpc(4, 'tools/call', {
      name: 'edit_file',
      arguments: { path: 'a.txt', edits: [{ target: 'line1', replacement: 'FIRST' }, { target: 'line3', replacement: 'THIRD' }] },
    });
    expect(edit.result.isError).toBeFalsy();
    const after = await rpc(5, 'tools/call', { name: 'read_file', arguments: { path: 'a.txt' } });
    expect(after.result.content[0].text).toBe('FIRST\nline2\nTHIRD\n');

    // Denied .env and secret env var
    const envRead = await rpc(6, 'tools/call', { name: 'read_file', arguments: { path: '.env' } });
    expect(envRead.result.isError).toBe(true);
    expect(envRead.result.content[0].text).toContain('ACCESS_DENIED');

    const envVar = await rpc(7, 'tools/call', { name: 'get_env_var', arguments: { name: 'MCP_URL_API_KEY' } });
    expect(envVar.result.isError).toBe(true);
    expect(envVar.result.content[0].text).toContain('ACCESS_DENIED');

    // Close session
    const del = await fetch(mcpUrl, { method: 'DELETE', headers: { 'mcp-session-id': sid } });
    expect(del.status).toBe(200);
  });

  it('handles stateless Streamable HTTP without 404 on stale session IDs', async () => {
    const statelessConfig: AppConfig = {
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      urlApiKey: URL_KEY,
      noAuth: false,
      allowedRoots: [root],
      deniedPaths: [path.join(root, '.env')],
      enableShell: false,
      enableScreenshot: false,
      enableAgentMemory: false,
      blockSecretFiles: true,
      shellPoolSize: 0,
      commandTimeoutMs: 10_000,
      maxOutputBytes: 65_536,
      jsonResponse: true,
      stateless: true,
      sessionIdleTimeoutMs: 60_000,
      logRequests: false,
    };
    const bundle = createServerBundle(statelessConfig, path.join(root, '.test-undo-stateless'));
    const srv = await startHttpServer({ config: statelessConfig, createMcpServer: bundle.createMcpServer });
    const port = (srv.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp?key=${URL_KEY}`;
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    try {
      // Simulate a cloud worker sending a stale mcp-session-id after a server restart
      const r1 = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': 'stale-session-from-before-restart' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'b.txt' } } }),
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as any;
      expect(j1.result.content[0].text).toContain('hello beta');

      // DELETE in stateless mode also returns 200 instead of 404
      const rDel = await fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': 'stale-session-from-before-restart' } });
      expect(rDel.status).toBe(200);
    } finally {
      bundle.dispose();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
