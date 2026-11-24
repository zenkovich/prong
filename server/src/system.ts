import { sshDir } from './auth.js';
import { GIT_BIN } from './git/run.js';
import { STATE_DIR } from './state.js';
import * as win from './windows.js';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';

export const WIN = process.platform === 'win32';

/** Folders where installers put command-line tools that an engine started from the GUI may not have on its PATH. */
function toolDirs(): string[] {
  if (WIN) return [path.join(homedir(), '.local', 'bin'), ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : [])];
  return [`${homedir()}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'];
}

/**
 * The environment of a tool the engine starts: its own, with the tool folders first on the search path. Windows
 * spells the variable `Path` and treats names case-insensitively, so one key is kept: with both `Path` and `PATH`
 * which one the child sees is left to chance.
 */
export function toolEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const isPath = (k: string) => (WIN ? k.toUpperCase() === 'PATH' : k === 'PATH');
  const env: Record<string, string | undefined> = {};
  let search = '';
  for (const [k, v] of Object.entries({ ...process.env, ...extra })) {
    if (isPath(k)) search = v ?? '';
    else env[k] = v;
  }
  env.PATH = [...toolDirs(), search].filter(Boolean).join(path.delimiter);
  return env as NodeJS.ProcessEnv;
}

/**
 * A program on the tool search path, as Windows finds one: only names with an extension of PATHEXT (npm puts an
 * extensionless shell script next to its `.cmd`, which Windows cannot start). On other systems the bare file.
 */
export function findExecutable(bin: string, env: Record<string, string | undefined> = toolEnv() as Record<string, string | undefined>): string | null {
  const isFile = (f: string) => {
    try {
      return statSync(f).isFile();
    } catch (e: any) {
      // an app execution alias (wt.exe, python.exe in WindowsApps) cannot be stat'ed, only seen as a link; it starts
      try {
        return WIN && (e?.code === 'EACCES' || e?.code === 'UNKNOWN') && lstatSync(f).isSymbolicLink();
      } catch {
        return false;
      }
    }
  };
  if (bin.includes('/') || bin.includes('\\')) return isFile(bin) ? bin : null;
  const exts: string[] = WIN ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean) : [''];
  const named = WIN && exts.some((e) => bin.toLowerCase().endsWith(e.toLowerCase()));
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const e of named ? [''] : exts) {
      const f = path.join(dir.replace(/^"|"$/g, ''), bin + e);
      if (isFile(f)) return f;
    }
  }
  return null;
}

let gitRoot: string | null | undefined;
/**
 * The folder of Git for Windows that holds the git the engine runs (`git --exec-path` is
 * <root>/mingw64/libexec/git-core), with its sh, bash and Git Bash; null elsewhere or without it.
 */
export function gitForWindows(): string | null {
  if (!WIN) return null;
  if (gitRoot !== undefined) return gitRoot;
  gitRoot = null;
  try {
    const exec = execFileSync(GIT_BIN, ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim();
    for (const up of ['../../..', '../../../..']) {
      const root = path.resolve(exec, up);
      if (existsSync(path.join(root, 'bin', 'bash.exe')) || existsSync(path.join(root, 'usr', 'bin', 'sh.exe'))) return (gitRoot = root);
    }
  } catch {
    /* no git on the PATH */
  }
  return gitRoot;
}

/** The bash of Git for Windows (Claude Code on Windows runs its commands in it). */
export function gitBash(): string | null {
  const root = gitForWindows();
  const f = root ? path.join(root, 'bin', 'bash.exe') : '';
  return f && existsSync(f) ? f : null;
}

/** A POSIX shell for scripts (`.sh`, PRONG_UI_BUILD_CMD): /bin/sh, or on Windows Git's sh; null without one. */
export function posixShell(): string | null {
  if (!WIN) return '/bin/sh';
  const root = gitForWindows();
  for (const f of root ? [path.join(root, 'bin', 'sh.exe'), path.join(root, 'usr', 'bin', 'sh.exe')] : []) if (existsSync(f)) return f;
  return findExecutable('sh');
}

// cmd.exe's special characters (the rules of cross-spawn)
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
function cmdArg(arg: string): string {
  if (/[\r\n]/.test(arg)) throw new Error('an argument with a line break cannot be passed through cmd.exe');
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(CMD_META, '^$1');
}

/**
 * How Windows starts a file it cannot run by itself. A shell script runs in Git's sh. A `.cmd` that npm wrote to
 * start a Node script (claude.cmd of `npm i -g @anthropic-ai/claude-code`) runs that script with Node directly:
 * through cmd.exe a prompt with line breaks, quotes or `&` would not survive. Any other `.cmd` or `.bat` goes
 * through cmd.exe with its arguments escaped (node refuses to start one without a shell).
 */
export function launcher(cmd: string, args: string[]): { cmd: string; args: string[]; verbatim?: boolean } {
  if (!WIN) return { cmd, args };
  const ext = path.extname(cmd).toLowerCase();
  if (ext === '.sh') {
    const sh = posixShell();
    if (!sh) throw new Error(`${cmd} is a shell script, and no sh was found (it comes with Git for Windows)`);
    return { cmd: sh, args: [cmd, ...args] };
  }
  if (ext !== '.cmd' && ext !== '.bat') return { cmd, args };
  try {
    const shim = readFileSync(cmd, 'utf8');
    const m = shim.match(/"%(?:~)?dp0%?\\([^"]+\.(?:c|m)?js)"\s+%\*/i);
    // an Electron app's command (code.cmd, cursor.cmd) runs its .js with its own executable, not with Node
    if (m && !/ELECTRON_RUN_AS_NODE/i.test(shim)) {
      const dir = path.dirname(cmd);
      const own = path.join(dir, 'node.exe');
      return { cmd: existsSync(own) ? own : process.execPath, args: [path.join(dir, m[1]), ...args] };
    }
  } catch {
    /* unreadable: through cmd.exe */
  }
  const line = [cmdArg(cmd), ...args.map(cmdArg)].join(' ');
  return { cmd: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/** Ends a process with what it started: its process group elsewhere, its tree on Windows (taskkill /T). */
function stopTree(child: ReturnType<typeof spawn>, group: boolean) {
  try {
    if (WIN && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
    else if (group && child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}

/** Runs a system command and resolves with stdout; rejects on non-zero exit. */
export function run(cmd: string, args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string>; onLine?: (l: string) => void; signal?: AbortSignal; verbatim?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // abortable runs get their own process group so a stop also ends the tools they started (shells, git, tsc)
    const group = !!opts.signal && !WIN;
    let how: ReturnType<typeof launcher>;
    try {
      how = launcher(cmd, args);
    } catch (e) {
      reject(e);
      return;
    }
    // `verbatim`: Windows arguments already quoted by the caller (explorer.exe reads /select,"<path>" its own way)
    const child = spawn(how.cmd, how.args, { cwd: opts.cwd, detached: group, env: toolEnv(opts.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: how.verbatim ?? opts.verbatim });
    let stopped = false;
    const onAbort = () => {
      stopped = true;
      stopTree(child, group);
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('close', () => opts.signal?.removeEventListener('abort', onAbort));
    // Stopped: the run is over when the process is, not when its pipes close. What a script started may hold them
    // open after it (on Windows, a program Git's sh started is not in the tree taskkill /T ends).
    child.on('exit', (code) => {
      if (!stopped) return;
      child.stdout.destroy();
      child.stderr.destroy();
      settle(code);
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let pending = '';
    const feed = (b: Buffer) => {
      if (!opts.onLine) return;
      pending += b.toString('utf8');
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() ?? '';
      for (const p of parts) if (p.trim()) opts.onLine(p);
    };
    child.stdout.on('data', (b: Buffer) => {
      out.push(b);
      feed(b);
    });
    child.stderr.on('data', (b: Buffer) => {
      err.push(b);
      feed(b);
    });
    child.on('error', reject);
    let settled = false;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (opts.onLine && pending.trim()) opts.onLine(pending);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    };
    child.on('close', settle);
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

// ---------- open / reveal / terminal (macOS `open` and AppleScript; Windows in windows.ts) ----------

export async function openWith(app: string, target: string) {
  if (WIN) return win.openWith(app, target);
  const r = await run('open', app ? ['-a', app, target] : [target]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `open failed (${r.code})`);
}
export async function reveal(target: string) {
  if (WIN) return win.reveal(target);
  const r = await run('open', ['-R', target]);
  if (r.code !== 0) throw new Error(r.stderr.trim());
}
/**
 * A command in a new terminal window that the user watches and types into (Claude Code's installer, its sign-in):
 * Windows PowerShell on Windows, Terminal on macOS; elsewhere the error says what to run.
 */
export async function runInTerminal(title: string, cmd: { powershell: string; sh: string }) {
  if (WIN) return win.runInConsole(title, cmd.powershell);
  if (process.platform === 'darwin') {
    const quoted = cmd.sh.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const r = await run('osascript', ['-e', `tell application "Terminal" to do script "${quoted}"`, '-e', 'tell application "Terminal" to activate']);
    if (r.code !== 0) throw new Error(r.stderr.trim() || 'Terminal did not open');
    return;
  }
  throw new Error(`Run this in a terminal: ${cmd.sh}`);
}

export async function openTerminal(app: string, dir: string) {
  if (WIN) return win.openTerminal(app, dir);
  if (/iterm/i.test(app)) {
    const script = `tell application "iTerm"\n activate\n create window with default profile\n tell current session of current window to write text "cd " & quoted form of "${dir}"\nend tell`;
    await run('osascript', ['-e', script]);
  } else {
    await run('osascript', ['-e', `tell application "Terminal" to do script "cd " & quoted form of "${dir}"`, '-e', 'tell application "Terminal" to activate']);
  }
}

// ---------- ssh keys ----------

export interface SshKeyInfo {
  name: string;
  type: string;
  bits: number;
  fingerprint: string;
  comment: string;
  publicKey: string;
  inAgent: boolean;
  hasPassphrase: boolean | null;
}

export async function listSshKeys(): Promise<SshKeyInfo[]> {
  const dir = sshDir();
  if (!existsSync(dir)) return [];
  const agent = await run('ssh-add', ['-l', '-E', 'sha256']).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const agentFps = new Set(agent.stdout.split('\n').map((l) => l.split(' ')[1]).filter(Boolean));
  const out: SshKeyInfo[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.pub')) continue;
    const pub = readFileSync(path.join(dir, f), 'utf8').trim();
    const fp = await run('ssh-keygen', ['-l', '-E', 'sha256', '-f', path.join(dir, f)]);
    const m = fp.stdout.trim().match(/^(\d+) (\S+) (.*) \((\w+)\)$/);
    const priv = path.join(dir, f.replace(/\.pub$/, ''));
    let hasPassphrase: boolean | null = null;
    if (existsSync(priv)) {
      const head = readFileSync(priv, 'utf8').slice(0, 400);
      hasPassphrase = /ENCRYPTED/.test(head) ? true : /BEGIN OPENSSH PRIVATE KEY/.test(head) ? null : false;
      if (hasPassphrase === null) {
        // openssh format: try to read without passphrase
        const t = await run('ssh-keygen', ['-y', '-P', '', '-f', priv]);
        hasPassphrase = t.code !== 0;
      }
    }
    out.push({ name: f.replace(/\.pub$/, ''), type: m ? m[4].toLowerCase() : pub.split(' ')[0].replace('ssh-', ''), bits: m ? parseInt(m[1], 10) : 0, fingerprint: m ? m[2] : '', comment: m ? m[3] : '', publicKey: pub, inAgent: m ? agentFps.has(m[2]) : false, hasPassphrase });
  }
  return out;
}

/** a key file name in the SSH folder: no path, nothing ssh-keygen could read as an option */
export function sshKeyFile(name: string): string {
  if (!/^[A-Za-z0-9_@+][A-Za-z0-9._@+-]*$/.test(name) || name.endsWith('.pub')) throw new Error(`Not a key file name: "${name}" (letters, digits, . _ - @ +; no folders)`);
  return path.join(sshDir(), name);
}

/**
 * A new key pair in the SSH folder (~/.ssh, or PRONG_SSH_DIR — the folder the key list reads: a key written to
 * ~/.ssh while the list read another folder never showed up, and a test run wrote into the user's ~/.ssh).
 */
export async function generateSshKey(name: string, type: 'ed25519' | 'rsa' | 'ecdsa', passphrase: string, comment: string) {
  const file = sshKeyFile(name);
  if (existsSync(file)) throw new Error(`${file} already exists`);
  mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
  const user = process.env.USER ?? process.env.USERNAME ?? userInfo().username;
  const args = ['-q', '-t', type, ...(type === 'rsa' ? ['-b', '4096'] : []), '-C', comment || `${user}@prong`, '-N', passphrase, '-f', file];
  const r = await run('ssh-keygen', args);
  if (r.code !== 0) throw new Error(r.stderr.trim());
  return { file };
}

export async function addKeyToAgent(name: string, useKeychain = true) {
  const file = sshKeyFile(name);
  if (!existsSync(file)) throw new Error(`${file} does not exist`);
  // --apple-use-keychain is macOS's own; the agent of Windows' OpenSSH is a service that keeps keys by itself
  const r = await run('ssh-add', [...(useKeychain && process.platform === 'darwin' ? ['--apple-use-keychain'] : []), file]);
  if (r.code === 0) return;
  const said = r.stderr.trim();
  if (WIN && /connect(ing)? to (the )?agent|openssh-ssh-agent|no such file/i.test(said))
    throw new Error('The OpenSSH Authentication Agent service is not running. Start it once in an administrator PowerShell: Get-Service ssh-agent | Set-Service -StartupType Automatic; Start-Service ssh-agent');
  throw new Error(said || 'ssh-add failed (passphrase-protected keys must be added from a terminal once)');
}

export async function testSsh(host: string, onLine?: (l: string) => void) {
  const r = await run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', `git@${host}`], { onLine });
  const text = (r.stdout + r.stderr).trim();
  // github/gitlab exit 1 after a successful greeting
  const ok = /successfully authenticated|Welcome to GitLab|logged in as/i.test(text);
  return { ok, output: text };
}

// ---------- secrets: the macOS Keychain (`security`), the Windows Credential Manager ----------

const SERVICE = 'space.zenkovich.prong';

/**
 * Secrets this engine has read or written on Windows: each Credential Manager call starts PowerShell (a few
 * hundred ms), and a token is read for every fetch, pull and push of an account. A secret missing is not kept, so
 * one added from elsewhere is seen at the next read.
 */
const credentialCache = new Map<string, string>();

/**
 * An engine started for tests (PRONG_TEST_MODE) keeps its secrets in a file of its own state folder: a test run
 * never reads or writes the user's Keychain (signing in, out, or checking an account there would).
 */
const testSecrets = () => (process.env.PRONG_TEST_MODE ? path.join(STATE_DIR(), 'test-secrets.json') : null);
function readTestSecrets(file: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}
function writeTestSecrets(file: string, all: Record<string, string>) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(all, null, 2), { mode: 0o600 });
}

export async function setSecret(account: string, value: string) {
  const test = testSecrets();
  if (test) return writeTestSecrets(test, { ...readTestSecrets(test), [account]: value });
  if (WIN) {
    credentialCache.delete(account);
    await win.setCredential(SERVICE, account, value);
    credentialCache.set(account, value);
    return;
  }
  await run('security', ['delete-generic-password', '-s', SERVICE, '-a', account]).catch(() => null);
  const r = await run('security', ['add-generic-password', '-s', SERVICE, '-a', account, '-w', value, '-U']);
  if (r.code !== 0) throw new Error(r.stderr.trim());
}
export async function getSecret(account: string): Promise<string | null> {
  const test = testSecrets();
  if (test) return readTestSecrets(test)[account] ?? null;
  if (WIN) {
    const kept = credentialCache.get(account);
    if (kept !== undefined) return kept;
    const v = await win.getCredential(SERVICE, account);
    if (v !== null) credentialCache.set(account, v);
    return v;
  }
  const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w']);
  return r.code === 0 ? r.stdout.trim() : null;
}
export async function deleteSecret(account: string) {
  const test = testSecrets();
  if (test) {
    const all = readTestSecrets(test);
    delete all[account];
    return writeTestSecrets(test, all);
  }
  if (WIN) {
    credentialCache.delete(account);
    return win.deleteCredential(SERVICE, account);
  }
  await run('security', ['delete-generic-password', '-s', SERVICE, '-a', account]).catch(() => null);
}

// ---------- which ----------

export async function which(bin: string): Promise<string | null> {
  if (WIN) return findExecutable(bin);
  if (!/^[\w.+-]+$/.test(bin)) return null; // the name goes into a shell command line
  const r = await run('/bin/sh', ['-lc', `command -v ${bin}`]);
  return r.code === 0 ? r.stdout.trim().split('\n').pop() ?? null : null;
}
