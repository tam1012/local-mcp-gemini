import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { AppError, type PathGuard, toErrorResult } from '../security.js';
import type { UndoStore } from '../undo-store.js';
import { resolveWindowsPowerShell, type ShellExecutor } from '../shell-pool.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function detectImageMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export function registerMediaTools(
  server: McpServer,
  config: AppConfig,
  guard: PathGuard,
  shell: ShellExecutor,
  undo: UndoStore
): void {
  server.tool(
    'read_image',
    'Read an image file (PNG/JPEG/GIF/WebP, max 5MB) and return it as an MCP image block.',
    { path: z.string().describe('Image path inside allowed roots') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ path: input }) => {
      try {
        const file = await guard.resolveExisting(input);
        const st = await stat(file);
        if (st.size > MAX_IMAGE_BYTES) throw new AppError('INVALID_ARGUMENT', 'Image exceeds 5MB limit');
        const buf = await readFile(file);
        const mimeType = detectImageMime(buf);
        if (!mimeType) throw new AppError('INVALID_ARGUMENT', `Unsupported image format: ${file}`);
        return {
          content: [{ type: 'image', data: buf.toString('base64'), mimeType }],
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  server.tool(
    'screenshot',
    'Capture the desktop screen and return it as an MCP image (optionally save a copy inside allowed roots).',
    {
      format: z.enum(['png', 'jpeg']).optional().default('jpeg'),
      save_path: z.string().optional().describe('Optional path inside allowed roots to keep a copy'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async ({ format, save_path }) => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-shot-'));
      try {
        if (!config.enableScreenshot) {
          throw new AppError('DISABLED', 'Screenshot tool is disabled (MCP_ENABLE_SCREENSHOT=false)');
        }
        const outPath = path.join(tmpDir, `screen.${format === 'png' ? 'png' : 'jpg'}`);

        if (process.platform === 'win32') {
          const imgFmt = format === 'png' ? 'Png' : 'Jpeg';
          const lit = outPath.replace(/'/g, "''");
          const psScript = [
            // Without DPI awareness Windows reports a scaled-down size and part of the screen is cut off
            "Add-Type -Namespace Lmcp -Name Dpi -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr v); [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();'",
            'try { $aware = [Lmcp.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { $aware = $false }',
            'if (-not $aware) { [void][Lmcp.Dpi]::SetProcessDPIAware() }',
            'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
            '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
            '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
            '$g = [System.Drawing.Graphics]::FromImage($bmp)',
            '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)',
            `$bmp.Save('${lit}', [System.Drawing.Imaging.ImageFormat]::${imgFmt})`,
            '$g.Dispose(); $bmp.Dispose()',
          ].join('; ');
          const res = await shell.spawnProcess(
            resolveWindowsPowerShell(),
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript],
            tmpDir,
            15_000,
            65_536
          );
          if (res.exitCode !== 0) {
            throw new AppError('COMMAND_FAILED', `Screenshot failed: ${res.stderr.trim() || res.error || 'unknown error'}`);
          }
        } else if (process.platform === 'darwin') {
          const args = format === 'jpeg' ? ['-x', '-t', 'jpg', outPath] : ['-x', outPath];
          const res = await shell.spawnProcess('screencapture', args, tmpDir, 15_000, 65_536);
          if (res.exitCode !== 0) throw new AppError('COMMAND_FAILED', `screencapture failed: ${res.stderr}`);
        } else {
          throw new AppError('UNSUPPORTED', 'Screenshot is currently implemented for Windows and macOS');
        }

        const buf = await readFile(outPath);
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new AppError('INVALID_ARGUMENT', `Screenshot exceeds 5MB (${buf.length} bytes); retry with format="jpeg"`);
        }
        if (save_path?.trim()) {
          const dest = await guard.resolveForWrite(save_path);
          await undo.runExclusive(async () => {
            await undo.captureBefore(dest, 'write_file');
            await mkdir(path.dirname(dest), { recursive: true });
            await copyFile(outPath, dest);
          });
        }
        return {
          content: [{ type: 'image', data: buf.toString('base64'), mimeType: format === 'png' ? 'image/png' : 'image/jpeg' }],
        };
      } catch (err) {
        return toErrorResult(err);
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  );
}
