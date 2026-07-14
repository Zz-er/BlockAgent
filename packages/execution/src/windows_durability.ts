import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface NodeDirectoryDurabilityOptions {
  readonly platform?: NodeJS.Platform;
  /** Test seam for the native primitive. Production callers omit it. */
  readonly sync_windows_directory?: (directory: string) => Promise<void>;
}

/**
 * Flush a Windows parent directory with Win32 CreateFileW + FlushFileBuffers.
 *
 * CreateFileW needs FILE_FLAG_BACKUP_SEMANTICS to acquire a directory handle; the
 * handle is opened with FILE_ADD_SUBDIRECTORY, the directory-specific write bit
 * accepted by FlushFileBuffers. GENERIC_WRITE is intentionally too broad for
 * established volume roots under normal Windows ACLs. Any
 * missing PowerShell/.NET/Win32 capability or flush failure rejects, which makes the
 * caller fail closed instead of claiming a durable rename it cannot verify.
 */
export async function syncWindowsDirectoryStrict(directory: string): Promise<void> {
  const encodedPath = Buffer.from(directory, 'utf8').toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.ComponentModel;',
    'using System.Runtime.InteropServices;',
    'public static class BlockAgentDirectoryFlush {',
    ' [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateFile(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);',
    ' [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FlushFileBuffers(IntPtr handle);',
    ' [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);',
    '}',
    '"@',
    `$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))`,
    '$h = [BlockAgentDirectoryFlush]::CreateFile($path,0x00000004,0x7,[IntPtr]::Zero,3,0x02000000,[IntPtr]::Zero)',
    'if ($h.ToInt64() -eq -1) { throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error(), "CreateFileW directory handle failed") }',
    'try { if (-not [BlockAgentDirectoryFlush]::FlushFileBuffers($h)) { throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error(), "FlushFileBuffers directory flush failed") } }',
    'finally { [void][BlockAgentDirectoryFlush]::CloseHandle($h) }',
  ].join("\n");
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    await execFileAsync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ], { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 });
  } catch {
    throw new Error('Windows parent-directory FlushFileBuffers durability verification failed');
  }
}

export function directorySyncFor(options: NodeDirectoryDurabilityOptions = {}): (directory: string) => Promise<void> {
  if ((options.platform ?? process.platform) === 'win32') {
    return options.sync_windows_directory ?? syncWindowsDirectoryStrict;
  }
  return async () => undefined;
}
