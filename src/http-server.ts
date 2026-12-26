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
const GZIP_MIN_BYTES = 1024;
const GZIP_LEVEL = 3;

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function logTs(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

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

/**
 * Compress every JSON response (including the ones the MCP SDK writes) when the client accepts gzip.
 * Other content types, such as SSE streams, pass through untouched.
 */
function enableGzip(req: IncomingMessage, res: ServerResponse): { isPending: () => boolean } {
  let pending = false;
  if (!/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?\s*(?:,|$))/i.test(String(req.headers['accept-encoding'] ?? ''))) {
    return { isPending: () => false };
  }

  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  const flushHeaders = res.flushHeaders.bind(res);
  let held: { status: number; statusMessage?: string; headers: Record<string, unknown>; chunks: Buffer[] } | undefined;

  const hold = (chunk: unknown) => {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) held!.chunks.push(Buffer.from(chunk as string));
  };

  res.writeHead = ((status: number, ...rest: unknown[]) => {
    const statusMessage = typeof rest[0] === 'string' ? rest[0] : undefined;
    const rawHeaders = rest[rest.length - 1];
    const headersObj =
      rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)
        ? (rawHeaders as Record<string, unknown>)
        : undefined;
    const type =
      (headersObj ? Object.entries(headersObj).find(([k]) => k.toLowerCase() === 'content-type')?.[1] : undefined) ??
      res.getHeader('content-type');
    if (!String(type ?? '').startsWith('application/json')) return writeHead(status, ...rest);
    held = { status, statusMessage, headers: { ...(headersObj ?? {}) }, chunks: [] };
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
    const { status, statusMessage, headers, chunks } = held;
    held = undefined;
    const raw = Buffer.concat(chunks);
    const finishWrite = (body: Buffer) => {
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      try {
        if (statusMessage !== undefined) writeHead(status, statusMessage, headers);
        else writeHead(status, headers);
        end(body);
      } catch {
        // Socket may have closed while gzip was running on the threadpool
      }
    };
    if (raw.length < GZIP_MIN_BYTES) {
      finishWrite(raw);
      return res;
    }
    pending = true;
    gzip(raw, { level: GZIP_LEVEL }, (err, packed) => {
      pending = false;
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      if (!err) {
        res.removeHeader('content-length');
        for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-length') delete headers[k];
        Object.assign(headers, { 'content-encoding': 'gzip', 'content-length': packed.length, vary: 'Accept-Encoding' });
      }
      finishWrite(err ? raw : packed);
    });
    return res;
  }) as typeof res.end;

  return { isPending: () => pending || Boolean(held) };
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch (err) {
        reject(new HttpError(400, `Invalid JSON body: ${(err as Error).message}`));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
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
  const sseTransports = new Map<string, { transport: SSEServerTransport; server: McpServer }>();

  const closeSession = (id: string, reason: string) => {
    const rec = sessions.get(id);
    if (!rec) return;
    sessions.delete(id);
    rec.server.close().catch(() => {});
    if (config.logRequests) {
      console.error(`[${logTs()}] [session] closed ${id.slice(0, 8)} (${reason})`);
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
    const gz = enableGzip(req, res);

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    // Prefix instead of resolving: "//" is a valid request path but not a valid relative URL
    const parsedUrl = new URL(rawUrl.startsWith('/') ? `http://localhost${rawUrl}` : rawUrl, 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (config.logRequests) {
      res.on('finish', () => {
        console.error(
          `[${logTs()}] [http] ${method} ${maskUrl(rawUrl)} -> ${res.statusCode} ${(performance.now() - start).toFixed(1)}ms${res.getHeader('content-encoding') === 'gzip' ? ' gzip' : ''}`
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
        transport.onclose = () => {
          sseTransports.delete(transport.sessionId);
          mcp.close().catch(() => {});
        };
        await mcp.connect(transport);
        sseTransports.set(transport.sessionId, { transport, server: mcp });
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
          await sse.transport.handlePostMessage(req, res, body);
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
      if (!res.headersSent && !res.writableEnded && !gz.isPending()) {
        if (err instanceof HttpError) {
          if (err.status === 413) res.setHeader('Connection', 'close');
          sendJson(res, err.status, { error: err.message });
        } else {
          sendJson(res, 500, { error: (err as Error).message || 'Internal server error' });
        }
      }
    }
  };

  // One bad request must never take the whole server down
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`[${logTs()}] [http] rejected malformed request: ${(err as Error).message}`);
      if (res.headersSent) res.destroy();
      else sendJson(res, 400, { error: 'Bad request' });
    });
  });

  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 1_000;
  server.on('close', () => {
    if (sweepTimer) clearInterval(sweepTimer);
    for (const id of [...sessions.keys()]) closeSession(id, 'shutdown');
    for (const [id, rec] of [...sseTransports.entries()]) {
      sseTransports.delete(id);
      rec.server.close().catch(() => {});
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      const port = (server.address() as AddressInfo).port;
      console.error(`[${logTs()}] [${SERVER_NAME} v${SERVER_VERSION}] listening on http://${config.host}:${port}/mcp`);
      console.error(`  roots: ${config.allowedRoots.join(', ')}`);
      console.error(
        `  auth: ${auth.enabled ? 'enabled' : 'disabled'} | shell: ${config.enableShell} (pool=${config.shellPoolSize}) | memory: ${config.enableAgentMemory} | json: ${config.jsonResponse} | stateless: ${config.stateless}`
      );
      console.error(`MCP_HTTP_LISTENING port=${port}`);
      resolve(server);
    });
  });
}
