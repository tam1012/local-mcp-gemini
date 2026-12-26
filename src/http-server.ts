import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzip } from 'node:zlib';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SERVER_NAME, SERVER_VERSION, type AppConfig } from './config.js';
import { createAuthChecker } from './security.js';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const KEEP_ALIVE_MS = 65_000;

export interface HttpRuntime {
  config: AppConfig;
  createMcpServer: () => McpServer;
}

interface SessionRecord {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
  inFlight: number;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const raw = Buffer.from(JSON.stringify(payload), 'utf-8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': raw.length,
  });
  res.end(raw);
}

const GZIP_MIN_BYTES = 1024;

/**
 * Compress every JSON response (including the ones the MCP SDK writes) when the client accepts gzip.
 * Other content types, such as SSE streams, pass through untouched.
 */
function enableGzip(req: IncomingMessage, res: ServerResponse): void {
  if (!/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?\s*(?:,|$))/i.test(String(req.headers['accept-encoding'] ?? ''))) return;

  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  const flushHeaders = res.flushHeaders.bind(res);
  let held: { status: number; headers: Record<string, unknown>; chunks: Buffer[] } | undefined;

  const hold = (chunk: unknown) => {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) held!.chunks.push(Buffer.from(chunk as string));
  };

  res.writeHead = ((status: number, ...rest: unknown[]) => {
    const headers = rest[rest.length - 1];
    const type =
      headers && typeof headers === 'object' && !Array.isArray(headers)
        ? Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1]
        : undefined;
    if (!String(type ?? '').startsWith('application/json')) return writeHead(status, ...rest);
    held = { status, headers: { ...(headers as Record<string, unknown>) }, chunks: [] };
    return res;
  }) as typeof res.writeHead;

  res.write = ((...args: unknown[]) => {
    if (!held) return write(...args);
    hold(args[0]);
    return true;
  }) as typeof res.write;

  res.flushHeaders = () => {
    if (!held) flushHeaders();
  };

  res.end = ((...args: unknown[]) => {
    if (!held) return end(...args);
    hold(args[0]);
    const { status, headers, chunks } = held;
    held = undefined;
    const raw = Buffer.concat(chunks);
    if (raw.length < GZIP_MIN_BYTES) {
      writeHead(status, headers);
      return end(raw);
    }
    gzip(raw, (err, packed) => {
      if (!err) {
        res.removeHeader('content-length');
        for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-length') delete headers[k];
        Object.assign(headers, { 'content-encoding': 'gzip', 'content-length': packed.length, vary: 'Accept-Encoding' });
      }
      writeHead(status, headers);
      end(err ? raw : packed);
    });
    return res;
  }) as typeof res.end;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS, HEAD');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, mcp-session-id, mcp-protocol-version, last-event-id'
  );
  res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function maskUrl(url: string): string {
  return url.replace(/([?&]key=)[^&]*/gi, '$1***');
}

export function startHttpServer(runtime: HttpRuntime): Promise<Server> {
  const { config, createMcpServer } = runtime;
  const auth = createAuthChecker(config.apiKey, config.urlApiKey);
  const sessions = new Map<string, SessionRecord>();
  const sseTransports = new Map<string, SSEServerTransport>();

  const closeSession = (id: string, reason: string) => {
    const rec = sessions.get(id);
    if (!rec) return;
    sessions.delete(id);
    rec.server.close().catch(() => {});
    if (config.logRequests) {
      console.error(`[session] closed ${id.slice(0, 8)} (${reason})`);
    }
  };

  let sweepTimer: NodeJS.Timeout | undefined;
  if (config.sessionIdleTimeoutMs > 0) {
    sweepTimer = setInterval(() => {
      const cutoff = Date.now() - config.sessionIdleTimeoutMs;
      for (const [id, rec] of sessions) {
        if (rec.inFlight === 0 && rec.lastSeen < cutoff) closeSession(id, 'idle');
      }
    }, Math.min(60_000, config.sessionIdleTimeoutMs));
    sweepTimer.unref();
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const start = performance.now();
    setCors(res);
    enableGzip(req, res);

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    // Prefix instead of resolving: "//" is a valid request path but not a valid relative URL
    const parsedUrl = new URL(rawUrl.startsWith('/') ? `http://localhost${rawUrl}` : rawUrl, 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (config.logRequests) {
      res.on('finish', () => {
        console.error(
          `[http] ${method} ${maskUrl(rawUrl)} -> ${res.statusCode} ${(performance.now() - start).toFixed(1)}ms${res.getHeader('content-encoding') === 'gzip' ? ' gzip' : ''}`
        );
      });
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Unauthenticated health probe (never exposes config or keys)
    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { status: 'ok', server: SERVER_NAME, version: SERVER_VERSION });
      return;
    }

    // Constant-time auth BEFORE parsing request body
    const authResult = auth.verify(req.headers.authorization, parsedUrl.searchParams.get('key'));
    if (authResult === 'missing') {
      sendJson(res, 401, { error: 'Missing Authorization header or key parameter' });
      return;
    }
    if (authResult === 'invalid') {
      sendJson(res, 403, { error: 'Invalid API key' });
      return;
    }

    try {
      // Legacy SSE connect
      if (method === 'GET' && pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res);
        const mcp = createMcpServer();
        transport.onclose = () => sseTransports.delete(transport.sessionId);
        await mcp.connect(transport);
        sseTransports.set(transport.sessionId, transport);
        return;
      }

      // Streamable HTTP POST (/mcp, /, /sse, /messages)
      if (method === 'POST' && (pathname === '/mcp' || pathname === '/' || pathname === '/sse' || pathname === '/messages')) {
        // Normalize Accept header expected by MCP SDK StreamableHTTPServerTransport
        const accept = String(req.headers.accept ?? '');
        if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
          req.headers.accept = 'application/json, text/event-stream';
        }

        const body = await readJsonBody(req);
        const sseSid = parsedUrl.searchParams.get('sessionId') ?? (req.headers['mcp-session-id'] as string | undefined);
        const sse = sseSid ? sseTransports.get(sseSid) : undefined;
        if (sse) {
          await sse.handlePostMessage(req, res, body);
          return;
        }

        // Stateless Streamable HTTP mode: no in-memory session table, immune to server restarts
        // and concurrent multi-worker cloud requests (never returns 404 on stale mcp-session-id).
        if (config.stateless) {
          const mcp = createMcpServer();
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: config.jsonResponse,
          });
          try {
            await mcp.connect(transport);
            await transport.handleRequest(req, res, body);
          } finally {
            await transport.close().catch(() => {});
            await mcp.close().catch(() => {});
          }
          return;
        }

        const sid = req.headers['mcp-session-id'] as string | undefined;
        if (sid) {
          const rec = sessions.get(sid);
          if (!rec) {
            sendJson(res, 404, {
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Session not found or expired' },
              id: (body as any)?.id ?? null,
            });
            return;
          }
          rec.inFlight++;
          rec.lastSeen = Date.now();
          try {
            await rec.transport.handleRequest(req, res, body);
          } finally {
            rec.inFlight = Math.max(0, rec.inFlight - 1);
            rec.lastSeen = Date.now();
          }
          return;
        }

        // New Streamable HTTP session
        const mcp = createMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: config.jsonResponse,
          onsessioninitialized: (id) => {
            sessions.set(id, { transport, server: mcp, lastSeen: Date.now(), inFlight: 0 });
          },
          onsessionclosed: (id) => closeSession(id, 'closed'),
        });
        transport.onclose = () => {
          if (transport.sessionId) closeSession(transport.sessionId, 'transport-close');
        };
        try {
          await mcp.connect(transport);
          await transport.handleRequest(req, res, body);
        } finally {
          if (!transport.sessionId || !sessions.has(transport.sessionId)) {
            mcp.close().catch(() => {});
          }
        }
        return;
      }

      // Streamable HTTP GET (/mcp, /)
      if (method === 'GET' && (pathname === '/mcp' || pathname === '/')) {
        if (config.stateless) {
          if (String(req.headers.accept ?? '').includes('text/event-stream')) {
            res.writeHead(405, { Allow: 'POST, DELETE', 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Method Not Allowed in stateless mode' }));
            return;
          }
          sendJson(res, 200, {
            status: 'ok',
            server: SERVER_NAME,
            version: SERVER_VERSION,
            mode: 'stateless',
            endpoints: { mcp: '/mcp', sse: '/sse', health: '/health' },
          });
          return;
        }
        const sid = req.headers['mcp-session-id'] as string | undefined;
        if (sid) {
          const rec = sessions.get(sid);
          if (!rec) {
            sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
            return;
          }
          rec.lastSeen = Date.now();
          await rec.transport.handleRequest(req, res);
          rec.lastSeen = Date.now();
          return;
        }
        sendJson(res, 200, {
          status: 'ok',
          server: SERVER_NAME,
          version: SERVER_VERSION,
          mode: 'stateful',
          endpoints: { mcp: '/mcp', sse: '/sse', health: '/health' },
        });
        return;
      }

      // Session termination DELETE
      if (method === 'DELETE' && (pathname === '/mcp' || pathname === '/' || pathname === '/sse')) {
        if (config.stateless) {
          sendJson(res, 200, { status: 'closed', mode: 'stateless' });
          return;
        }
        const sid = req.headers['mcp-session-id'] as string | undefined;
        const rec = sid ? sessions.get(sid) : undefined;
        if (rec && sid) {
          await rec.transport.handleRequest(req, res);
          closeSession(sid, 'client');
          if (!res.headersSent) sendJson(res, 200, { status: 'closed' });
        } else {
          sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        }
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: (err as Error).message || 'Internal server error' });
      }
    }
  };

  // One bad request must never take the whole server down
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`[http] rejected malformed request: ${(err as Error).message}`);
      if (res.headersSent) res.destroy();
      else sendJson(res, 400, { error: 'Bad request' });
    });
  });

  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 1_000;
  server.on('close', () => {
    if (sweepTimer) clearInterval(sweepTimer);
    for (const id of [...sessions.keys()]) closeSession(id, 'shutdown');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      const port = (server.address() as AddressInfo).port;
      console.error(`[${SERVER_NAME} v${SERVER_VERSION}] listening on http://${config.host}:${port}/mcp`);
      console.error(`  roots: ${config.allowedRoots.join(', ')}`);
      console.error(
        `  auth: ${auth.enabled ? 'enabled' : 'disabled'} | shell: ${config.enableShell} (pool=${config.shellPoolSize}) | memory: ${config.enableAgentMemory} | json: ${config.jsonResponse} | stateless: ${config.stateless}`
      );
      console.error(`MCP_HTTP_LISTENING port=${port}`);
      resolve(server);
    });
  });
}
