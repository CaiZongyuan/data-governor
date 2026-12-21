import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { checkRuntimeDirectory } from './discovery.ts';

// Windows ignores POSIX modes. Set the ACL when the directory is created so that
// the lock and both the temporary and published discovery files inherit it.
const createPrivateWindowsDirectory = `
$ErrorActionPreference = 'Stop'
$path = $env:DG_RUNTIME_DIRECTORY
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$security = [System.Security.AccessControl.DirectorySecurity]::new()
$security.SetOwner($user)
$security.SetAccessRuleProtection($true, $false)
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
$security.AddAccessRule($rule)
$directory = [System.IO.Directory]::CreateDirectory($path, $security)
if ($directory.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Invalid daemon runtime directory.' }
$actual = $directory.GetAccessControl()
$rules = $actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $user -or
    ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference -ne $user })) {
  throw 'The daemon runtime directory must be private to the current user.'
}
`;

async function prepareRuntimeDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', createPrivateWindowsDirectory], {
      env: { ...process.env, DG_RUNTIME_DIRECTORY: directory },
      // Allow a cold PowerShell start on Windows within the client's 15 s startup budget.
      timeout: 10_000,
      windowsHide: true,
    });
  } else {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  await checkRuntimeDirectory(directory);
}

export async function acquireInstanceLock(directory: string): Promise<DatabaseSync | null> {
  await prepareRuntimeDirectory(directory);
  const db = new DatabaseSync(join(directory, 'daemon.lock.sqlite'));
  try {
    // The OS drops SQLite's locks if the process exits. The database path remains stable.
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch (error) {
    db.close();
    if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' && (error.errcode & 0xff) === 5) {
      return null;
    }
    throw error;
  }
}
