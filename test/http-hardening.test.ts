import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from './helpers.js';

let s: TestServer;
beforeAll(async () => { s = await startTestServer(); });
afterAll(() => s.close());

const rawRequest = (port: number, target: string) =>
  new Promise<string>((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let out = '';
    sock.on('data', (d) => { out += d; });
    sock.on('error', () => {});
    sock.on('close', () => resolve(out.split('\r\n')[0]));
  });

describe('HTTP hardening', () => {
  it('survives malformed request paths sent without a key', async () => {
    // Separate process: the original bug killed the whole server
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
    const child = spawn(process.execPath, [cli, '--http', '--port', '0', '--root', s.root, '--disable-shell', '--api-key', 'x'.repeat(40)], {
      cwd: s.root,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let log = '';
        child.stderr.on('data', (d) => {
          log += d;
          const m = /MCP_HTTP_LISTENING port=(\d+)/.exec(log);
          if (m) resolve(Number(m[1]));
        });
        child.once('exit', () => reject(new Error(log)));
      });
      expect(await rawRequest(port, '//')).toContain('401');
      for (const target of ['///', '//?key=x', '/%', 'http://[bad/']) {
        expect(await rawRequest(port, target)).toMatch(/ 40[013] /);
      }
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
    }
  });

  it('gzips large tool responses only when the client accepts it', async () => {
    const content = Array.from({ length: 3000 }, (_, i) => `dòng ${i}: nội dung tiếng Việt`).join('\n');
    writeFileSync(path.join(s.root, 'big.txt'), content);

    const packed = await s.post('read_file', { path: 'big.txt' }, { 'accept-encoding': 'gzip' });
    expect(packed.headers.get('content-encoding')).toBe('gzip');
    expect(Number(packed.headers.get('content-length'))).toBeLessThan(Buffer.byteLength(content) / 3);
    expect(((await packed.json()) as any).result.content[0].text).toBe(content);

    // fetch() always adds its own Accept-Encoding, so use node:http for the plain case
    const plain = await new Promise<{ enc?: string; body: string }>((resolve, reject) => {
      const req = http.request(
        { port: s.port, host: '127.0.0.1', path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip;q=0' } },
        (res) => {
          let body = '';
          res.setEncoding('utf-8');
          res.on('data', (d) => { body += d; });
          res.on('end', () => resolve({ enc: res.headers['content-encoding'], body }));
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'big.txt' } } }));
    });
    expect(plain.enc).toBeUndefined();
    expect(JSON.parse(plain.body).result.content[0].text).toBe(content);
  });

  it('returns 400 Bad Request for malformed JSON body instead of 500', async () => {
    const res = await fetch(`http://127.0.0.1:${s.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{not-valid-json',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toContain('Invalid JSON');
  });
});
