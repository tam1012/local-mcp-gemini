import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { queryAgentMemory, sanitizeMemoryText } from '../src/memory-reader.js';

let fakeHome: string;
let safeNote: string;
let twoFaNote: string;

beforeAll(() => {
  fakeHome = mkdtempSync(path.join(os.tmpdir(), 'lmcp-mem-'));
  const claudeDir = path.join(fakeHome, '.claude', 'projects', 'd--demo-app', 'memory');
  mkdirSync(claudeDir, { recursive: true });
  safeNote = path.join(claudeDir, 'deploy.md');
  twoFaNote = path.join(claudeDir, 'reference-2fa-google-secrets.md');
  writeFileSync(safeNote, '# Deploy Guide\nVPS IP: 1.2.3.4\napi_key=sk-supersecret123456\nBearer eyJhbGciOiJIUzI1NiJ9.abcdefg.hijklmn\n');
  writeFileSync(twoFaNote, 'otpauth://totp/secret\n');
});

afterAll(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('native cross-agent memory reader', () => {
  it('redacts secrets and quarantines 2FA file', async () => {
    const clean = sanitizeMemoryText('password=abc123\napi_key=sk-1234567890abcd');
    expect(clean).not.toContain('abc123');
    expect(clean).not.toContain('sk-1234567890abcd');

    const map = await queryAgentMemory({ mode: 'Map', homeDir: fakeHome, all: true });
    expect(map.length).toBe(1);

    const hits = await queryAgentMemory({ mode: 'Search', query: 'deploy', homeDir: fakeHome, all: true });
    expect(hits.length).toBe(1);

    const readOk = (await queryAgentMemory({ mode: 'Read', memoryPath: safeNote, homeDir: fakeHome })) as any[];
    expect(readOk[0].status).toBe('ok');
    expect(readOk[0].content).toContain('[REDACTED:');
    expect(readOk[0].content).not.toContain('sk-supersecret123456');

    const read2fa = (await queryAgentMemory({ mode: 'Read', memoryPath: twoFaNote, homeDir: fakeHome })) as any[];
    expect(read2fa[0].status).toBe('quarantined');
    expect(read2fa[0].content).toBe('');

    const rejected = (await queryAgentMemory({ mode: 'Read', memoryPath: path.join(fakeHome, 'other.md'), homeDir: fakeHome })) as any[];
    expect(rejected[0].status).toBe('rejected');
  });
});
