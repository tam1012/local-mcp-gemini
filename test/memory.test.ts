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

  it.each([
    '**Password:** Dummy123',
    'Password: `Dummy123`',
    'Mật khẩu: Dummy123',
    'Mật khẩu (root VPS): Dummy123',
    'mat khau = Dummy123',
    'pass: Dummy123',
    'mk: Dummy123',
    'PIN: Dummy123',
    'password là Dummy123',
    '| password | Dummy123 |',
    '| User | Password |\n|---|---|\n| admin | Dummy123 |',
    '| User | Password |\r\n|---|---|\r\n| admin | Dummy123 |\r\n',
    '`API_KEY`: Dummy123',
    'MCP_URL_API_KEY=Dummy123',
    'DB_PASSWORD="Dummy123"',
    'password = "my Dummy123 pass"',
    'Mật khẩu: "pass Dummy123 dài"',
    'Key: AIzaSyDummy1234567890123456789012345678',
    'Bot: 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5Dummy123',
    'Tailscale: tskey-auth-k1234567890Dummy123',
    'AWS: AKIAIOSFODNN7EXAMPLE',
    'https://host.example/mcp?key=Dummy123',
  ])('redacts %j', (note) => {
    const cleaned = sanitizeMemoryText(note);
    expect(cleaned).not.toContain('Dummy123');
    expect(cleaned).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('quarantines additional 2FA/TOTP/recovery code filenames', async () => {
    const totpFile = path.join(path.dirname(safeNote), 'google-2fa.md');
    writeFileSync(totpFile, 'codes: 123456\n');
    const res = (await queryAgentMemory({ mode: 'Read', memoryPath: totpFile, homeDir: fakeHome })) as any[];
    expect(res[0].status).toBe('quarantined');
    expect(res[0].content).toBe('');
  });

  it('redacts spaced app passwords but keeps ordinary notes readable', () => {
    expect(sanitizeMemoryText('Mật khẩu ứng dụng: abcd efgh ijkl mnop')).not.toMatch(/abcd|mnop/);
    for (const note of ['Test pass: 14/14', '| Cổng | 8123 |', 'Khởi động lại: pm2 restart app', 'Max tokens: 4096']) {
      expect(sanitizeMemoryText(note)).toBe(note);
    }
  });

  it('never leaks a table password through search snippets', async () => {
    writeFileSync(path.join(path.dirname(safeNote), 'accounts.md'), '| User | Password |\n|---|---|\n| zebra | Dummy123 |\n');
    const hits = (await queryAgentMemory({ mode: 'Search', query: 'zebra', homeDir: fakeHome, all: true })) as any[];
    expect(hits[0].snippet).toContain('zebra');
    expect(hits[0].snippet).not.toContain('Dummy123');
  });
});
