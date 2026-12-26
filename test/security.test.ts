import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildConfig, parseCli } from '../src/config.js';
import { AppError, assertSafeEnvName, createAuthChecker, PathGuard } from '../src/security.js';

let tmp: string;
let root: string;
let deniedFile: string;
let outsideFile: string;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'lmcp-sec-'));
  root = path.join(tmp, 'workspace');
  mkdirSync(root, { recursive: true });
  deniedFile = path.join(root, '.env');
  outsideFile = path.join(tmp, 'outside.txt');
  writeFileSync(deniedFile, 'SECRET=123');
  writeFileSync(outsideFile, 'nope');
  writeFileSync(path.join(root, 'ok.txt'), 'hello');
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('PathGuard', () => {
  it('allows paths inside root and rejects outside/traversal/denied paths', async () => {
    const guard = new PathGuard([root], [deniedFile]);
    expect(await guard.resolveExisting('ok.txt')).toBeTruthy();
    expect(() => guard.resolve('../outside.txt')).toThrow(AppError);
    expect(() => guard.resolve(outsideFile)).toThrow(AppError);
    expect(() => guard.resolve('.env')).toThrow(AppError);
    expect(() => guard.resolve(deniedFile)).toThrow(AppError);
    expect(guard.isRoot(root)).toBe(true);
    expect(guard.isAllowed(deniedFile)).toBe(false);
  });

  it('automatically blocks secret filenames in nested subdirectories while allowing .env.example', () => {
    const guard = new PathGuard([root], [], true);
    expect(() => guard.resolve('sub/.env')).toThrow(AppError);
    expect(() => guard.resolve('sub/.env.local')).toThrow(AppError);
    expect(() => guard.resolve('sub/.env.production')).toThrow(AppError);
    expect(() => guard.resolve('certs/server.pem')).toThrow(AppError);
    expect(() => guard.resolve('certs/server.pem.')).toThrow(AppError);
    expect(() => guard.resolve('certs/private.key')).toThrow(AppError);
    expect(() => guard.resolve('certs/private.key::$DATA')).toThrow(AppError);
    expect(() => guard.resolve('sub/.env::$DATA')).toThrow(AppError);
    expect(() => guard.resolve('keys/id_rsa')).toThrow(AppError);
    expect(() => guard.resolve('keys/id_rsa::$DATA')).toThrow(AppError);
    expect(() => guard.resolve('.env.example')).not.toThrow();
    expect(() => guard.resolve('sub/.env.sample')).not.toThrow();

    const optOutGuard = new PathGuard([root], [], false);
    expect(() => optOutGuard.resolve('sub/.env.local')).not.toThrow();
  });

  it('detects parent directories of explicitly denied paths', () => {
    const deepDenied = path.join(root, 'parent', 'vault');
    const guard = new PathGuard([root], [deepDenied], true);
    expect(guard.containsDeniedEntry(path.join(root, 'parent'))).toBe(true);
    expect(guard.containsDeniedEntry(root)).toBe(true);
    expect(guard.containsDeniedEntry(path.join(root, 'parent2'))).toBe(false);
  });
});

describe('assertSafeEnvName', () => {
  it('blocks sensitive env vars and allows benign ones', () => {
    for (const bad of ['MCP_API_KEY', 'MCP_URL_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'AUTH_HEADER']) {
      expect(() => assertSafeEnvName(bad)).toThrow(AppError);
    }
    expect(() => assertSafeEnvName('PATH')).not.toThrow();
    expect(() => assertSafeEnvName('COMPUTERNAME')).not.toThrow();
  });
});

describe('createAuthChecker', () => {
  it('validates Bearer and ?key= tokens in constant time', () => {
    const auth = createAuthChecker('bearer-secret-123', 'url-secret-456');
    expect(auth.verify(undefined, null)).toBe('missing');
    expect(auth.verify('Bearer wrong', null)).toBe('invalid');
    expect(auth.verify(undefined, 'wrong')).toBe('invalid');
    expect(auth.verify('Bearer bearer-secret-123', null)).toBe('ok');
    expect(auth.verify(undefined, 'url-secret-456')).toBe('ok');
  });
});

describe('buildConfig secure defaults', () => {
  it('defaults shell to false in HTTP mode and true in stdio mode, and stateless to true', () => {
    const httpDef = buildConfig(parseCli(['--http']), {});
    expect(httpDef.enableShell).toBe(false);
    expect(httpDef.stateless).toBe(true);
    expect(httpDef.blockSecretFiles).toBe(true);

    const stdioDef = buildConfig(parseCli(['--stdio']), {});
    expect(stdioDef.enableShell).toBe(true);

    const httpOptIn = buildConfig(parseCli(['--http', '--enable-shell', '--stateful']), {});
    expect(httpOptIn.enableShell).toBe(true);
    expect(httpOptIn.stateless).toBe(false);

    const httpEnvOptIn = buildConfig(parseCli(['--http']), { MCP_ENABLE_SHELL: 'true' });
    expect(httpEnvOptIn.enableShell).toBe(true);
  });
});
