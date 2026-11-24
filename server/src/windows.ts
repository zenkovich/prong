/**
 * Windows counterparts of the macOS services in system.ts: files and links opened with their programs, Explorer,
 * a terminal and the Credential Manager for secrets. They run in Windows PowerShell 5.1, which every Windows 10 and
 * 11 has. A script travels base64-encoded and its inputs in PRONG_* variables and on stdin, so no path, URL or
 * secret is ever parsed as part of a command line.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { findExecutable, gitForWindows, run } from './system.js';

const SYSTEM_ROOT = process.env.SystemRoot ?? 'C:\\Windows';
const POWERSHELL = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const PRELUDE = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Read-Input { $m = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($m); [Text.Encoding]::UTF8.GetString($m.ToArray()) }
function Send-Text([string]$s) { $b = [Text.Encoding]::UTF8.GetBytes($s); $o = [Console]::OpenStandardOutput(); $o.Write($b, 0, $b.Length); $o.Flush() }`;

/** Runs a Windows PowerShell script; an error comes back as its message on stderr and exit code 1. */
export function powershell(script: string, opts: { env?: Record<string, string>; input?: string } = {}) {
  const body = `${PRELUDE}\ntry {\n${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const encoded = Buffer.from(body, 'utf16le').toString('base64');
  return run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env: opts.env, input: opts.input ?? '' });
}

/** One argument of a Windows command line, quoted the way programs read it back (CommandLineToArgvW). */
export function winQuote(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

/**
 * Starts a program, a document or a link the way Explorer does (ShellExecute: file associations, App Paths, a new
 * console window for a console program) and does not wait for it. The PRONG_* variables are dropped first, so the
 * program does not inherit them.
 */
export async function shellStart(file: string, args: string[] = [], dir?: string, opts: { hidden?: boolean; wait?: boolean } = {}) {
  const env: Record<string, string> = { PRONG_FILE: file, PRONG_ARGS: args.map(winQuote).join(' '), PRONG_DIR: dir ?? '', PRONG_HIDDEN: opts.hidden ? '1' : '', PRONG_WAIT: opts.wait ? '1' : '' };
  const r = await powershell(
    `$a = @{ FilePath = $env:PRONG_FILE }
if ($env:PRONG_ARGS) { $a.ArgumentList = $env:PRONG_ARGS }
if ($env:PRONG_DIR) { $a.WorkingDirectory = $env:PRONG_DIR }
if ($env:PRONG_HIDDEN) { $a.WindowStyle = 'Hidden' }
if ($env:PRONG_WAIT) { $a.Wait = $true }
Remove-Item Env:PRONG_FILE, Env:PRONG_ARGS, Env:PRONG_DIR, Env:PRONG_HIDDEN, Env:PRONG_WAIT -ErrorAction SilentlyContinue
Start-Process @a`,
    { env },
  );
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Windows could not open ${file}`);
}

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]+:\/\//i.test(s) && !/^file:/i.test(s);
const local = (p: string) => path.win32.normalize(p);

// what a double click would run rather than show: Open never starts a program from a repository
const RUNS = /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|hta|cpl|lnk|reg|pif|appref-ms)$/i;

const LOCALAPPDATA = process.env.LOCALAPPDATA ?? '';
const PROGRAMS = [process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'];
const inPrograms = (rel: string) => PROGRAMS.map((p) => path.join(p, rel));

/** Editors by the names Preferences offer (the macOS application names): where they install, their command. */
const KNOWN: Record<string, { exe: string[]; cli: string[] }> = {
  'visual studio code': { exe: [path.join(LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'), ...inPrograms('Microsoft VS Code\\Code.exe')], cli: ['code'] },
  cursor: { exe: [path.join(LOCALAPPDATA, 'Programs', 'cursor', 'Cursor.exe')], cli: ['cursor'] },
  windsurf: { exe: [path.join(LOCALAPPDATA, 'Programs', 'Windsurf', 'Windsurf.exe')], cli: ['windsurf'] },
  'sublime text': { exe: [...inPrograms('Sublime Text\\sublime_text.exe'), ...inPrograms('Sublime Text 3\\sublime_text.exe')], cli: ['subl'] },
  'sublime merge': { exe: inPrograms('Sublime Merge\\sublime_merge.exe'), cli: ['smerge'] },
  'notepad++': { exe: inPrograms('Notepad++\\notepad++.exe'), cli: ['notepad++'] },
  zed: { exe: [path.join(LOCALAPPDATA, 'Programs', 'Zed', 'Zed.exe')], cli: ['zed'] },
  'beyond compare': { exe: [...inPrograms('Beyond Compare 5\\BCompare.exe'), ...inPrograms('Beyond Compare 4\\BCompare.exe')], cli: ['bcompare'] },
  winmerge: { exe: inPrograms('WinMerge\\WinMergeU.exe'), cli: ['winmergeu'] },
  notepad: { exe: [path.join(SYSTEM_ROOT, 'System32', 'notepad.exe')], cli: ['notepad'] },
};
const ALIASES: Record<string, string> = { code: 'visual studio code', vscode: 'visual studio code', 'vs code': 'visual studio code', subl: 'sublime text', 'sublime text 4': 'sublime text' };

/** A program named in Preferences: a known editor, a command on the PATH, or the path to its .exe. */
export function resolveProgram(name: string): string | null {
  const n = name.trim().replace(/^"|"$/g, '');
  if (!n) return null;
  if (/[\\/]/.test(n)) return existsSync(n) ? n : null;
  const key = n.toLowerCase().replace(/\.app$/, '');
  const known = KNOWN[ALIASES[key] ?? key];
  for (const f of known?.exe ?? []) if (existsSync(f)) return f;
  for (const c of [...(known?.cli ?? []), n]) {
    const f = findExecutable(c);
    if (f) return f;
  }
  return null;
}

/** A file or a link: with the program named (`app`), or with what Windows opens it with. */
export async function openWith(app: string, target: string) {
  const what = isUrl(target) ? target : local(target);
  if (!app.trim()) {
    if (!isUrl(what) && RUNS.test(what)) throw new Error(`${path.basename(what)} is a program or a script; Prong does not start those. Reveal it in Explorer instead.`);
    return shellStart(what);
  }
  const program = resolveProgram(app);
  // a name Windows itself knows (App Paths) still opens; anything else says what to set
  if (!program && /[\\/]/.test(app)) throw new Error(`${app} was not found. Set the program in Preferences → General: a name such as "Visual Studio Code", a command on the PATH or the path to its .exe.`);
  await shellStart(program ?? app.trim(), [what]).catch((e) => {
    throw new Error(`${app} could not open ${what}: ${e.message}. Set the program in Preferences → General: a name such as "Visual Studio Code", a command on the PATH or the path to its .exe.`);
  });
}

/** The file or folder selected in a new Explorer window. */
export async function reveal(target: string) {
  const p = local(target);
  if (!existsSync(p)) throw new Error(`${p} does not exist`);
  // explorer.exe returns 1 even when the window opened, so its code says nothing; a path cannot contain quotes
  await run(path.join(SYSTEM_ROOT, 'explorer.exe'), [`/select,"${p}"`], { verbatim: true });
}

/** The Git Bash window of Git for Windows, if it is installed. */
function gitBashWindow(): string | null {
  const root = gitForWindows();
  const f = root ? path.join(root, 'git-bash.exe') : '';
  return f && existsSync(f) ? f : null;
}

/**
 * A terminal in a folder. The setting names it: Windows Terminal (also an empty one or "Terminal", the macOS default),
 * PowerShell, PowerShell 7 (pwsh), Command Prompt (cmd), Git Bash, or any program by name or path.
 */
export async function openTerminal(app: string, dir: string) {
  const d = local(dir);
  if (!existsSync(d)) throw new Error(`${d} does not exist`);
  const name = app.trim().toLowerCase();
  if (!name || name === 'terminal' || name === 'windows terminal' || name === 'wt' || name === 'wt.exe') {
    const wt = findExecutable('wt.exe');
    // Windows Terminal reads ';' as the end of a command
    if (wt) return shellStart(wt, ['-d', d.replace(/;/g, '\\;')]);
    return shellStart(POWERSHELL, ['-NoExit'], d);
  }
  if (name === 'powershell' || name === 'windows powershell') return shellStart(POWERSHELL, ['-NoExit'], d);
  if (name === 'pwsh' || name === 'powershell 7' || name === 'powershell core') {
    const pwsh = findExecutable('pwsh.exe');
    if (!pwsh) throw new Error('PowerShell 7 (pwsh) is not installed');
    return shellStart(pwsh, ['-NoExit'], d);
  }
  if (name === 'cmd' || name === 'cmd.exe' || name === 'command prompt') return shellStart(path.join(SYSTEM_ROOT, 'System32', 'cmd.exe'), [], d);
  if (name === 'git bash' || name === 'git-bash' || name === 'bash') {
    const gb = gitBashWindow();
    if (!gb) throw new Error('Git Bash was not found (it comes with Git for Windows)');
    return shellStart(gb, [`--cd=${d}`]);
  }
  const program = resolveProgram(app);
  if (!program) throw new Error(`The terminal "${app}" was not found. Set it in Preferences → General: Windows Terminal, PowerShell, Command Prompt, Git Bash or the path to a program.`);
  return shellStart(program, [], d);
}

/** A PowerShell script in a console window of its own that stays open when the script ends (-NoExit). */
export async function runInConsole(title: string, script: string) {
  const body = `$Host.UI.RawUI.WindowTitle = '${title.replace(/'/g, "''")}'\n${script}`;
  await shellStart(POWERSHELL, ['-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')]);
}

// ---------- Credential Manager ----------

/**
 * Generic credentials named `space.zenkovich.prong:<account>` (Control Panel → Credential Manager → Windows
 * Credentials), kept for this Windows user on this computer. The secret is stored as UTF-8; Credential Manager keeps
 * up to 2560 bytes, far more than a token needs.
 */
const CREDENTIALS = `Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class ProngCredentials {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr buffer);
  private const uint GENERIC = 1, LOCAL_MACHINE = 2;
  private const int NOT_FOUND = 1168;

  public static void Write(string target, string user, string secret) {
    byte[] blob = Encoding.UTF8.GetBytes(secret);
    if (blob.Length > 2560) throw new Exception("the secret is longer than Credential Manager keeps (2560 bytes)");
    IntPtr p = Marshal.AllocHGlobal(Math.Max(blob.Length, 1));
    try {
      Marshal.Copy(blob, 0, p, blob.Length);
      CREDENTIAL c = new CREDENTIAL();
      c.Type = GENERIC; c.TargetName = target; c.UserName = user; c.Persist = LOCAL_MACHINE;
      c.CredentialBlobSize = (uint)blob.Length; c.CredentialBlob = p;
      if (!CredWrite(ref c, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(p); }
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, GENERIC, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == NOT_FOUND) return null;
      throw new Win32Exception(e);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] blob = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, blob, 0, (int)c.CredentialBlobSize);
      return Encoding.UTF8.GetString(blob);
    } finally { CredFree(p); }
  }
  public static void Delete(string target) {
    if (!CredDelete(target, GENERIC, 0)) {
      int e = Marshal.GetLastWin32Error();
      if (e != NOT_FOUND) throw new Win32Exception(e);
    }
  }
}
'@`;

const credentialTarget = (service: string, account: string) => `${service}:${account}`;

export async function setCredential(service: string, account: string, secret: string) {
  const r = await powershell(`${CREDENTIALS}\n[ProngCredentials]::Write($env:PRONG_TARGET, $env:PRONG_ACCOUNT, (Read-Input))`, { env: { PRONG_TARGET: credentialTarget(service, account), PRONG_ACCOUNT: account }, input: secret });
  if (r.code !== 0) throw new Error(`Credential Manager did not keep the secret: ${r.stderr.trim()}`);
}

export async function getCredential(service: string, account: string): Promise<string | null> {
  const r = await powershell(`${CREDENTIALS}\n$v = [ProngCredentials]::Read($env:PRONG_TARGET)\nif ($v -eq $null) { exit 2 }\nSend-Text $v`, { env: { PRONG_TARGET: credentialTarget(service, account) } });
  if (r.code === 2) return null;
  if (r.code !== 0) throw new Error(`Credential Manager could not be read: ${r.stderr.trim()}`);
  return r.stdout;
}

export async function deleteCredential(service: string, account: string) {
  const r = await powershell(`${CREDENTIALS}\n[ProngCredentials]::Delete($env:PRONG_TARGET)`, { env: { PRONG_TARGET: credentialTarget(service, account) } });
  if (r.code !== 0) throw new Error(`Credential Manager did not delete the secret: ${r.stderr.trim()}`);
}
