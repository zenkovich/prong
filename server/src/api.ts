import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { LfsNotDownloaded, type LfsPick, lfsPatterns, mimeOf, Repo, RebaseTodoItem, safeRelPath, WORKTREE } from './git/repo.js';
import { accountAuth, hostOwner, NetAuth, RepoAuth, resolveAuth, sshAuth, sshDir, validKeyPath } from './auth.js';
import { allQueues, cancelQueued, LOCK_FILES, onQueueChange, QueueItem, queueFor } from './queue.js';
import { discardWithUndo, restoreFromUndo, saveForUndo } from './undo.js';
import { serveFile } from './http-file.js';
import { systemFileIcon } from './fileicons.js';
import { progressOf, runGit, StoppedError, withStop } from './git/run.js';
import { scanRepos } from './scan.js';
import { isInside, slashPath } from './git/paths.js';
import { loadSession, loadSettings, loadWorkspaces, readJson as readState, saveSession, saveSettings, saveWorkspaces, writeJson, Workspace } from './state.js';
import { addKeyToAgent, deleteSecret, generateSshKey, getSecret, listSshKeys, openTerminal, openWith, reveal, setSecret, testSsh, which } from './system.js';
import * as github from './github.js';
import { accountToken, serializeStored, SignInExpired, storedFrom, type TokenAccount } from './tokens.js';
import { checkClaude, explainProblem, installClaude, runAgent, signInClaude } from './agent.js';
import { attachDir, attachmentPath, attachmentsNote, saveAttachment } from './attachments.js';
import { getAvatar } from './avatars.js';
import { checkIncoming } from './origin.js';
import { AppSources, buildUi, currentUiBuild, engineOlderThanSources, resetUiToFactory } from './appsources.js';
import { buildApp, builtBundle, buildOutdated, newerBuildOnDisk, runningBundle, saveHandoff, scheduleRestart, shellPid, takeHandoff } from './appbuild.js';
import type { FileChange, Hunk } from './types.js';

/**
 * Local HTTP API for the Prong UI.
 *
 *   GET  /api/health                      → { ok, git, version }
 *   GET  /api/events                      → SSE stream of operation progress
 *   GET  /api/repos                       → known repositories (persisted in ~/.prong/repos.json)
 *   POST /api/repos/open   { path }       → validates and registers a repository
 *   POST /api/repos/clone  { url, dir, recursive } → long operation (opId)
 *   POST /api/repos/init   { path }
 *   POST /api/repos/forget { path }; POST /api/repos/move { path, workspace, from? }; POST /api/repos/pin { path, pinned }
 *   POST /api/repo/<op>    { path, ...args } → see OPS below; long ops return { opId }
 *   GET/PUT /api/workspaces, /api/settings; POST /api/scan { path, depth }
 *   POST /api/system/{open,reveal,terminal}; /api/ssh/{keys,generate,agentAdd,test}
 *   GET/POST/DELETE /api/accounts (GitHub, tokens in Keychain); POST /api/github/{repos,addKey,deviceStart,devicePoll}
 *   GET /api/agent/check (found, version, signed in); POST /api/agent/setup { step: install | signin } (a terminal window);
 *   POST /api/agent/run { prompt, cwd, mode } → long op streaming text; POST /api/ops/cancel { opId }
 *   GET  /api/blob?repo&rev&file   → file content at a revision (WORKTREE, :0 or any rev), byte ranges; a Git LFS
 *        file is its LFS object (404 while it is not downloaded: POST /api/repo/lfsDownload)
 *   POST /api/repo/{lfsFiles,lfsRestore,lfsDownload} → LFS files left as pointers, restoring them, one preview's object
 *   GET  /api/fileicon?ext         → the OS icon for a file extension (png/svg)
 *   POST /api/app/{prepare,record,revert,versions,diff,rebuild,factory} { sources } → agent versions of Prong's own
 *        sources (shadow git repository) and the interface build the desktop app serves
 *   POST /api/app/build { sources, ifNeeded } → macos/build.sh in the sources (a long op); POST /api/app/restart
 *        { sources, handoff } → Prong quits and opens the new build; GET /api/app/handoff → what the instance before
 *        handed over (once)
 *   GET  /*                  → static web build when PRONG_WEB_DIR is set (desktop app shell)
 */

export interface OpEvent {
  opId: string;
  label: string;
  /** broadcast notices that are not tied to an operation the client started */
  event?: 'ui-updated' | 'queue' | 'app-restarting';
  /** `queue`: the repository and its action queue; a background operation: the repository it runs in */
  repo?: string;
  items?: QueueItem[];
  line?: string;
  progress?: number | null;
  done?: boolean;
  error?: string;
  /** an operation nobody asked for (the fetch of a tab that opens): no "done" notice, only what it changed is read */
  background?: boolean;
  /** a background fetch's end: whether any remote branch or tag came, moved or went */
  changed?: boolean;
}

const WEB_DIR = process.env.PRONG_WEB_DIR ? path.resolve(process.env.PRONG_WEB_DIR) : null;
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.map': 'application/json' };
// resolved per call so tests can point PRONG_STATE_DIR at a temp folder after this module is loaded
const STATE_DIR = () => process.env.PRONG_STATE_DIR ?? path.join(homedir(), '.prong');
const REPOS_FILE = () => path.join(STATE_DIR(), 'repos.json');

interface KnownRepo {
  path: string;
  name: string;
  /** where the user put it (Open / Clone / Move); scans never change it */
  workspace: string;
  /** workspaces whose folder scans find it — membership derived from scan roots, maintained by /api/scan */
  workspaces?: string[];
  lastOpened: number;
  pinned?: boolean;
  /** how git signs in to its remotes; submodules and nested repositories inherit it (see auth.ts) */
  auth?: RepoAuth;
  /**
   * removed from the list ("Remove from list") while a workspace's scan still finds it: kept so the next scan does
   * not add it again; not listed; opening it again (Open, Clone) brings it back
   */
  hidden?: boolean;
  /** workspaces it was moved out of: their scans no longer list it there */
  excluded?: string[];
}

/** the branch a repository is on, from its HEAD file (no git process: the start screen lists every repository) */
function headBranch(dir: string): string {
  try {
    let gd = path.join(dir, '.git');
    if (statSync(gd).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gd, 'utf8'));
      if (!m) return '';
      gd = path.resolve(dir, m[1].trim());
    }
    const head = readFileSync(path.join(gd, 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : '';
  } catch {
    return '';
  }
}

function loadRepos(): KnownRepo[] {
  try {
    // entries saved before paths had one spelling on Windows read as the same folder they are
    return (JSON.parse(readFileSync(REPOS_FILE(), 'utf8')) as KnownRepo[]).map((r) => ({ ...r, path: slashPath(r.path) }));
  } catch {
    return [];
  }
}
function saveRepos(list: KnownRepo[]) {
  mkdirSync(STATE_DIR(), { recursive: true });
  writeFileSync(REPOS_FILE(), JSON.stringify(list, null, 2));
}

/** a folder from the client: `~` expanded; on Windows in forward slashes, the one spelling paths have (slashPath) */
function expandHome(p: string) {
  return slashPath(p.startsWith('~') ? path.join(homedir(), p.slice(1)) : p);
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const tokenDeps = { getSecret, setSecret, refresh: github.refreshUserToken, now: Date.now };

/** the account's token, renewed when it has expired; a sign-in that is gone is the user's to redo */
async function signedInToken(acc: TokenAccount): Promise<string> {
  try {
    return await accountToken(acc, tokenDeps);
  } catch (e) {
    if (e instanceof SignInExpired) throw new HttpError(400, e.message);
    throw e;
  }
}

/** a GitHub request of the account; a token GitHub refuses (revoked, or expired) is reported as a sign-in to redo */
async function asAccount<T>(acc: TokenAccount, call: (token: string) => Promise<T>): Promise<T> {
  try {
    return await call(await signedInToken(acc));
  } catch (e) {
    if (e instanceof github.GhUnauthorized) throw new HttpError(400, new SignInExpired(acc.login, acc.host, 'was refused by GitHub: revoked or expired').message);
    throw e;
  }
}

/**
 * Operations that do not go through the repository's action queue: reads, the long ones (they queue their work
 * themselves, see longOp), and removing a stale lock (the queue is what waits for it).
 */
const UNQUEUED = new Set([
  'snapshot', 'snapshotCached', 'status', 'log', 'commitFiles', 'commitFileDiff', 'logUntil', 'logPosition', 'stashFiles', 'fileDiff', 'mediaSides', 'blobFile', 'blame', 'lfsFiles', 'lfsRestore', 'lfsDownload',
  'config', 'globalConfig', 'logPage', 'logFile', 'searchLog', 'fileAt', 'submodules', 'submoduleChanges', 'submoduleCommits', 'submoduleRange', 'changedSubmodules', 'authInfo', 'setAuth', 'testAuth',
  'refsSnapshot', 'fetch', 'autoFetch', 'unshallow', 'followAllBranches', 'pull', 'push', 'pullBranch', 'syncBranch', 'pushTag', 'submoduleUpdate', 'pushBranches', 'removeLock',
]);
/** a list of strings from a request (anything else in it is dropped), at most `max` */
const strings = (v: unknown, max = 200_000): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : []);
/** what the queue shows for an operation: "Checkout ver/925", "Stage hunk" */
function opLabel(op: string, b: any): string {
  // the Checkout dialog's switch reads as the checkout it is
  if (op === 'switchBranch') return `Checkout ${String(b?.ref ?? '')}`;
  const words = op.replace(/([A-Z])/g, ' $1').toLowerCase();
  const what = b?.ref ?? b?.name ?? b?.branch ?? (Array.isArray(b?.paths) && b.paths.length === 1 ? b.paths[0] : Array.isArray(b?.paths) ? `${b.paths.length} files` : Array.isArray(b?.names) ? `${b.names.length} branches` : '');
  return `${words[0].toUpperCase()}${words.slice(1)}${what ? ` ${String(what)}` : ''}`;
}

/**
 * A connection (SSH key, account) as environment for git processes Prong does not start itself: its `-c` settings
 * become GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n, which every git command reads.
 */
export function gitEnvOf(a: { env: Record<string, string>; config: string[] } | null): Record<string, string> | undefined {
  if (!a) return undefined;
  const env: Record<string, string> = { ...a.env };
  a.config.forEach((c, i) => {
    const eq = c.indexOf('=');
    env[`GIT_CONFIG_KEY_${i}`] = eq < 0 ? c : c.slice(0, eq);
    env[`GIT_CONFIG_VALUE_${i}`] = eq < 0 ? 'true' : c.slice(eq + 1);
  });
  if (a.config.length) env.GIT_CONFIG_COUNT = String(a.config.length);
  return env;
}

/** Prong's test stand-in for Claude Code (tools/fake-claude.sh), named with either separator (tools\fake-claude.sh on Windows) */
const isTestAgent = (p: unknown) => typeof p === 'string' && /(^|[\\/])fake-claude\.sh$/i.test(p);

/** branch names from the client: strings that git cannot read as options */
function refNames(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 1000) throw new HttpError(400, 'bad branch list');
  for (const n of v) if (typeof n !== 'string' || !n || n.startsWith('-') || /[\0\s~^:?*[\\]/.test(n)) throw new HttpError(400, `bad branch name ${String(n)}`);
  return v as string[];
}

/** a commit id from the client (never an option) */
function commitId(v: unknown): string {
  const s = String(v ?? '');
  if (!/^[0-9a-f]{4,64}$/.test(s)) throw new HttpError(400, `bad commit ${s}`);
  return s;
}

/** lines of diff context from the client (Expand context): 3 by default, a whole number up to a million */
function contextLines(v: unknown): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 1_000_000) : 3;
}

/** a remote's name from the client: one git cannot read as an option or a path outside */
function remoteName(v: unknown): string {
  const s = String(v ?? '');
  if (!/^[A-Za-z0-9._/-]+$/.test(s) || s.startsWith('-') || s.includes('..')) throw new HttpError(400, `bad remote ${s}`);
  return s;
}

/** revisions for log commands: ref names and commit ids, plus the few set flags the history filter uses */
function safeRevs(revs: unknown): string[] {
  if (!Array.isArray(revs) || revs.length === 0) return ['--all'];
  const flags = new Set(['--all', '--branches', '--tags', '--remotes', 'HEAD']);
  for (const r of revs) if (typeof r !== 'string' || (r.startsWith('-') && !flags.has(r)) || r.includes('\0')) throw new HttpError(400, `bad revision ${String(r)}`);
  return revs as string[];
}

export function createApi(opts: { log?: (s: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  const clients = new Set<ServerResponse>();
  let opSeq = 0;

  const emit = (e: OpEvent) => {
    const data = `data: ${JSON.stringify(e)}\n\n`;
    for (const c of clients) c.write(data);
  };
  // the action queue of every repository, as it changes (queued, waiting for a lock, running)
  onQueueChange((dir, items) => emit({ opId: 'queue', label: 'queue', event: 'queue', repo: dir, items }));

  /** Runs a long git operation in the background and streams its progress. */
  const running = new Map<string, AbortController>();
  /**
   * The background fetch of each repository (by folder) while it runs, one at a time. It stays out of the action
   * queue, so staging or a commit never waits for the network; the queue's long operations (fetch, pull, push…) wait
   * for it instead, as git would fight it over the same remote refs.
   */
  const bgFetches = new Map<string, { opId: string; done: Promise<unknown> }>();
  /**
   * `dir`: the operation changes that repository, so it waits its turn in the repository's queue. `background`: an
   * operation nobody asked for, run outside the queue in the repository `repo` (its events say so).
   */
  const startOp = (label: string, fn: (progress: (line: string, p: number | null) => void, signal: AbortSignal) => Promise<unknown>, dir?: string, bg?: { repo: string }) => {
    const opId = `op${++opSeq}-${Date.now().toString(36)}`;
    const ctl = new AbortController();
    running.set(opId, ctl);
    const tag = bg ? { background: true, repo: bg.repo } : {};
    emit({ opId, label, progress: 0, ...tag });
    // Stop kills the git processes of the work (runGit reads the signal from withStop), or takes it out of the queue;
    // queued, the queue's own Stop (its list) stops it too
    const work = async (signal: AbortSignal) => {
      if (dir) await bgFetches.get(dir)?.done.catch(() => {});
      return withStop(signal, () => fn((line, p) => emit({ opId, label, line, progress: p, ...tag }), signal));
    };
    const done = (dir ? queueFor(dir).run(label, work, ctl.signal, opId) : work(ctl.signal))
      .then((v) => emit({ opId, label, done: true, progress: 1, ...tag, ...(bg ? { changed: !!(v as { changed?: boolean } | undefined)?.changed } : {}) }))
      .catch((err: Error) => emit({ opId, label, done: true, error: ctl.signal.aborted || err instanceof StoppedError ? 'Stopped' : err.message, ...tag }))
      .finally(() => running.delete(opId));
    return { opId, done };
  };
  const longOp = (label: string, fn: (progress: (line: string, p: number | null) => void, signal: AbortSignal) => Promise<unknown>, dir?: string) => ({ opId: startOp(label, fn, dir).opId });

  /** a connection setting as git needs it; a key or account that is gone is an error, not a silent fallback */
  const netAuthOf = async (auth: RepoAuth | null | undefined, where: string): Promise<NetAuth | null> => {
    if (!auth || auth.kind === 'default') return null;
    if (auth.kind === 'ssh') {
      const key = validKeyPath(auth.key);
      if (!key) throw new HttpError(400, `The SSH key ${auth.key} chosen for ${where} is not in ${sshDir()} any more. Pick another one in Connection settings.`);
      return sshAuth(key);
    }
    const acc = readState<any[]>('accounts.json', []).find((a) => a.id === auth.account);
    if (!acc) throw new HttpError(400, `The account ${auth.account} chosen for ${where} is not signed in any more. Sign in under Accounts, or pick another one in Connection settings.`);
    return accountAuth(acc.host, acc.login, await signedInToken(acc));
  };
  // every network command of a repository (and of anything inside it) signs in the way its settings say, and so does
  // every command that puts files in its working tree (Git LFS downloads them); a submodule without its own setting
  // signs in as its parent repository does
  Repo.auth = async (dir) => {
    const r = resolveAuth(loadRepos(), dir);
    return r ? netAuthOf(r.auth, path.basename(r.from)) : null;
  };
  Repo.authOwners = () => loadRepos().flatMap((r) => (r.auth ? [r.path] : []));
  const checkAuth = (a: unknown): RepoAuth | null => {
    if (a === null || a === undefined) return null;
    const x = a as RepoAuth;
    if (x.kind === 'default') return { kind: 'default' };
    if (x.kind === 'ssh' && validKeyPath(String(x.key))) return { kind: 'ssh', key: path.basename(validKeyPath(String(x.key))!) };
    if (x.kind === 'account' && readState<any[]>('accounts.json', []).some((acc) => acc.id === x.account)) return { kind: 'account', account: String(x.account) };
    throw new HttpError(400, 'unknown SSH key or account');
  };

  /** a repository address from the client: one git cannot read as an option */
  const cloneAddress = (v: unknown) => {
    const s = String(v ?? '').trim();
    if (!s || s.startsWith('-') || /[\0\n\r]/.test(s)) throw new HttpError(400, 'bad repository address');
    return s;
  };
  /**
   * Which connection to suggest for cloning an address: the one set for a registered repository whose origin has
   * the same host and owner (an organization's repositories usually share a key), with that repository's name.
   */
  const cloneHint = async (address: string): Promise<{ auth: RepoAuth; from: string } | null> => {
    const want = hostOwner(address);
    if (!want) return null;
    const repos = loadRepos();
    // a repository with its own setting first (homescapes, rather than its submodule that inherits it)
    for (const r of [...repos].sort((a, b) => (a.auth ? 0 : 1) - (b.auth ? 0 : 1))) {
      const own = resolveAuth(repos, r.path);
      if (!own || own.auth.kind === 'default' || !existsSync(r.path)) continue;
      const origin = (await runGit(['config', '--get', 'remote.origin.url'], { cwd: r.path, allowFail: true })).stdout.trim();
      const have = hostOwner(origin);
      if (have && have.host === want.host && have.owner.toLowerCase() === want.owner.toLowerCase()) return { auth: own.auth, from: r.name };
    }
    return null;
  };

  const repoOf = (body: any): Repo => {
    const p = expandHome(String(body?.path ?? ''));
    if (!p || !Repo.isRepo(p)) throw new HttpError(400, `Not a git repository: ${p}`);
    return new Repo(p);
  };

  type Handler = (body: any) => Promise<unknown>;
  const OPS: Record<string, Handler> = {
    snapshot: async (b) => repoOf(b).snapshot(b.limit ?? 300),
    snapshotCached: async (b) => repoOf(b).cachedSnapshot(),
    status: async (b) => repoOf(b).status(),
    log: async (b) => repoOf(b).log(b.limit ?? 500, b.revs ?? ['--all']),
    commitFiles: async (b) => repoOf(b).commitFiles(b.sha),
    commitFileDiff: async (b) => {
      if (!safeRelPath(String(b.file)) || (b.oldPath && !safeRelPath(String(b.oldPath)))) throw new HttpError(400, 'bad path');
      if (!/^([0-9a-f]{4,64}|stash@\{\d+\})$/.test(String(b.rev))) throw new HttpError(400, 'bad revision');
      return repoOf(b).commitFileDiff(String(b.rev), String(b.file), b.oldPath ? String(b.oldPath) : undefined, !!b.force, contextLines(b.context));
    },
    logUntil: async (b) => {
      if (!/^[0-9a-f]{40,64}$/.test(String(b.sha))) throw new HttpError(400, 'bad commit id');
      return repoOf(b).logUntil(String(b.sha), Math.max(0, Number(b.skip) || 0), Math.min(Math.max(0, Number(b.after) || 0), 5000), safeRevs(b.revs), Math.min(Number(b.max) || 200000, 1000000));
    },
    logPosition: async (b) => {
      if (!/^[0-9a-f]{40,64}$/.test(String(b.sha))) throw new HttpError(400, 'bad commit id');
      return repoOf(b).logPosition(String(b.sha), safeRevs(b.revs), Math.min(Number(b.max) || 200000, 1000000));
    },
    stashFiles: async (b) => repoOf(b).stashFiles(b.index),
    fileDiff: async (b) => repoOf(b).fileDiff(b.file, b.area, !!b.force, contextLines(b.context)),
    mediaSides: async (b) => repoOf(b).mediaSides(String(b.file), String(b.area), b.oldPath ? String(b.oldPath) : undefined),
    blobFile: async (b) => {
      const f = await repoOf(b).materializeBlob(String(b.rev), String(b.file));
      if (!f) throw new HttpError(404, `${b.file} does not exist at ${b.rev}`);
      return f;
    },
    // ---------- Git LFS ----------
    /** the working copy's LFS files still held as pointers (reads every LFS file of HEAD: seconds on a big repository) */
    lfsFiles: async (b) => repoOf(b).lfsFiles(),
    /** restore picked folders / files (or all) from Git LFS into the working copy: a long operation in the queue */
    lfsRestore: async (b) => {
      const r = repoOf(b);
      const pick: LfsPick = { all: b.all === true, folders: strings(b.folders), files: strings(b.files) };
      if (!pick.all && !lfsPatterns(pick).length) throw new HttpError(400, 'Nothing picked to restore');
      const n = Number(b.count) || 0;
      return longOp(`Restoring ${pick.all ? 'all Git LFS files' : n ? `${n} Git LFS file${n === 1 ? '' : 's'}` : 'Git LFS files'}`, (p) => r.lfsRestore(pick, p), r.dir);
    },
    /** download one side's LFS object for its preview; the working copy is not touched (so: no queue) */
    lfsDownload: async (b) => {
      const r = repoOf(b);
      const file = String(b.file ?? '');
      if (!safeRelPath(file)) throw new HttpError(400, 'Bad path');
      const rev = String(b.rev ?? WORKTREE);
      return longOp(`Downloading ${path.basename(file)} from Git LFS`, (p) => r.lfsDownload(rev, file, (l) => p(l, progressOf(l))));
    },
    blame: async (b) => {
      if (b.rev !== undefined && !/^[0-9a-f]{40,64}$/.test(String(b.rev))) throw new HttpError(400, 'bad revision');
      return repoOf(b).blame(b.file, b.rev);
    },
    stage: async (b) => repoOf(b).stage(b.paths),
    stageAll: async (b) => repoOf(b).stageAll(),
    unstage: async (b) => repoOf(b).unstage(b.paths),
    unstageAll: async (b) => repoOf(b).unstageAll(),
    // discarding keeps what it drops first (moved aside): the result's `undo` token puts it back (undoDiscard)
    // `staged` (on unless said otherwise, as Discard's tick is): in the submodules among the paths, what is staged
    // inside them goes too
    discard: async (b) => {
      const r = repoOf(b);
      return discardWithUndo(r, await r.discardPlan(strings(b.paths), { subStaged: b.staged !== false }));
    },
    // every submodule with changes goes as well, as each one discarded by itself (`staged`: the same tick)
    discardAll: async (b) => {
      const r = repoOf(b);
      const { undo, tooLarge } = await discardWithUndo(r, await r.discardPlan(null, { subStaged: b.staged !== false, allSubmodules: true }));
      return { undo, tooLarge };
    },
    undoDiscard: async (b) => restoreFromUndo(repoOf(b), String(b.token ?? '')),
    stageHunk: async (b) => repoOf(b).stageHunk(b.file as FileChange, b.hunk as Hunk),
    unstageHunk: async (b) => repoOf(b).unstageHunk(b.file as FileChange, b.hunk as Hunk),
    discardHunk: async (b) => {
      const r = repoOf(b);
      const f = b.file as FileChange;
      if (!safeRelPath(String(f?.path))) throw new HttpError(400, 'bad path');
      const undo = await saveForUndo(r, [f.path]);
      await r.discardHunk(f, b.hunk as Hunk);
      return { undo };
    },
    resolveConflict: async (b) => {
      // "both" writes the file: a path inside the repository only
      if (!safeRelPath(String(b.file))) throw new HttpError(400, 'bad path');
      if (!['ours', 'theirs', 'both'].includes(b.take)) throw new HttpError(400, 'take ours, theirs or both');
      return repoOf(b).resolveConflict(String(b.file), b.take);
    },
    /** a conflicted file resolved conflict by conflict (the view's picks), written and marked resolved */
    resolveConflictParts: async (b) => {
      if (!safeRelPath(String(b.file))) throw new HttpError(400, 'bad path');
      const choices = Array.isArray(b.choices) ? b.choices.map(String) : [];
      if (!choices.every((c: string) => ['ours', 'theirs', 'ours+theirs', 'theirs+ours', 'base'].includes(c))) throw new HttpError(400, 'bad choices');
      return repoOf(b).resolveConflictParts(String(b.file), choices);
    },
    commit: async (b) => ({ sha: await repoOf(b).commit(b.message, { amend: !!b.amend }) }),
    checkout: async (b) => repoOf(b).checkout(refNames([b.ref])[0]),
    checkoutWithStash: async (b) => repoOf(b).checkoutWithStash(refNames([b.ref])[0], b.start ? refNames([b.start])[0] : undefined),
    /** a lock file left by a git process that crashed: only one of git's lock files, unchanged for a minute */
    removeLock: async (b) => {
      const r = repoOf(b);
      const gd = (await r.git(['rev-parse', '--absolute-git-dir'])).stdout.trim();
      const name = String(b.lock ?? '');
      if (!LOCK_FILES.includes(name)) throw new HttpError(400, 'not a git lock file');
      const file = path.join(gd, name);
      if (!existsSync(file)) return { removed: false };
      if (Date.now() - statSync(file).mtimeMs < 60_000) throw new HttpError(409, `${name} changed less than a minute ago: a git process is probably still working`);
      unlinkSync(file);
      return { removed: true };
    },
    createBranch: async (b) => repoOf(b).createBranch(b.name, b.start ?? 'HEAD', !!b.checkout),
    /** the Checkout dialog: switch (or create a tracking branch), stash around it, merge or rebase on the way */
    switchBranch: async (b) =>
      repoOf(b).switchBranch({
        ref: refNames([b.ref])[0],
        start: b.start ? refNames([b.start])[0] : undefined,
        stash: !!b.stash,
        untracked: !!b.untracked,
        integrate: b.integrate ? { mode: b.integrate.mode === 'rebase' ? 'rebase' : 'merge', from: refNames([b.integrate.from])[0] } : undefined,
      }),
    deleteBranch: async (b) => repoOf(b).deleteBranch(b.name, !!b.force, b.remote),
    deleteRemoteBranch: async (b) => repoOf(b).deleteRemoteBranch(String(b.remote), String(b.branch)),
    deleteBranches: async (b) => repoOf(b).deleteBranches(refNames(b.names), !!b.force, !!b.withRemote),
    deleteRemoteBranches: async (b) => repoOf(b).deleteRemoteBranches(refNames(b.refs)),
    pushBranches: async (b) => {
      const r = repoOf(b);
      const names = refNames(b.names);
      const remote = refNames([b.remote ?? 'origin'])[0];
      return longOp(`Pushing ${names.length} branches`, async (p) => {
        const res = await r.pushBranches(names, remote, p);
        if (res.failed.length) throw new Error(`${res.failed.length} of ${names.length} not pushed:\n${res.failed.map((f) => `${f.name}: ${f.error}`).join('\n')}`);
      }, r.dir);
    },
    renameBranch: async (b) => repoOf(b).renameBranch(b.oldName, b.newName),
    setUpstream: async (b) => repoOf(b).setUpstream(b.branch, b.upstream),
    createTag: async (b) => repoOf(b).createTag(b.name, b.sha ?? 'HEAD', b.message),
    deleteTag: async (b) => repoOf(b).deleteTag(b.name),
    // what may stop on conflicts notes where it started: its Abort goes back exactly there (Repo.withRollback)
    merge: async (b) => {
      const r = repoOf(b);
      return r.withRollback(() => r.merge(b.source, { noFf: !!b.noFf, squash: !!b.squash }));
    },
    rebase: async (b) => {
      const r = repoOf(b);
      return r.withRollback(() => r.rebase(refNames([b.onto])[0], { preserveMerges: !!b.preserveMerges, autostash: !!b.autostash }));
    },
    rebaseInteractive: async (b) => {
      const r = repoOf(b);
      return r.withRollback(() => r.rebaseInteractive(refNames([b.onto])[0], b.todo as RebaseTodoItem[], { autostash: !!b.autostash }));
    },
    rebaseContinue: async (b) => repoOf(b).rebaseContinue(),
    rebaseAbort: async (b) => repoOf(b).abortOp(),
    mergeAbort: async (b) => repoOf(b).abortOp(),
    /** whichever is in progress, back to where it started (`force`: also when git refuses and Prong did not note the start) */
    abortOp: async (b) => repoOf(b).abortOp({ force: !!b.force }),
    // whichever of merge, rebase, cherry-pick and revert is in progress
    continueOp: async (b) => {
      const r = repoOf(b);
      const res = await r.continueOp();
      // finished: the changes set aside for it come back
      const settled = res.conflicts ? null : await r.settleRollback();
      return { ...res, settled };
    },
    cherryPick: async (b) => {
      const r = repoOf(b);
      return r.withRollback(() => r.cherryPick(commitId(b.sha)));
    },
    revert: async (b) => {
      const r = repoOf(b);
      return r.withRollback(() => r.revert(commitId(b.sha)));
    },
    reset: async (b) => {
      const mode = ['soft', 'mixed', 'hard', 'keep'].includes(b.mode) ? b.mode : 'mixed';
      if (!/^[0-9a-f]{4,64}$/.test(String(b.sha)) && !/^HEAD[~^]?\d*$/.test(String(b.sha))) throw new HttpError(400, 'bad commit');
      return repoOf(b).reset(String(b.sha), mode);
    },
    writeTree: async (b) => ({ tree: await repoOf(b).writeTree() }),
    readTree: async (b) => {
      if (!/^[0-9a-f]{40,64}$/.test(String(b.tree))) throw new HttpError(400, 'bad tree');
      return repoOf(b).readTree(String(b.tree));
    },
    restoreRef: async (b) => {
      const ref = String(b.ref ?? '');
      if (!/^refs\/(heads|tags)\/[^\s~^:?*[\\]+$/.test(ref) || ref.includes('..')) throw new HttpError(400, 'bad ref');
      if (!/^[0-9a-f]{40,64}$/.test(String(b.sha))) throw new HttpError(400, 'bad object');
      return repoOf(b).restoreRef(ref, String(b.sha));
    },
    deleteRefAt: async (b) => {
      const ref = String(b.ref ?? '');
      if (!/^refs\/(heads|tags)\/[^\s~^:?*[\\]+$/.test(ref) || ref.includes('..')) throw new HttpError(400, 'bad ref');
      if (!/^[0-9a-f]{40,64}$/.test(String(b.sha))) throw new HttpError(400, 'bad object');
      return repoOf(b).deleteRefAt(ref, String(b.sha));
    },
    stashPopCommit: async (b) => {
      if (!/^[0-9a-f]{40,64}$/.test(String(b.sha))) throw new HttpError(400, 'bad stash');
      return repoOf(b).stashPopCommit(String(b.sha));
    },
    stashStore: async (b) => {
      if (!/^[0-9a-f]{40,64}$/.test(String(b.sha))) throw new HttpError(400, 'bad stash');
      return repoOf(b).stashStore(String(b.sha), String(b.message ?? ''));
    },
    changedSubmodules: async (b) => {
      const rev = (v: unknown) => {
        if (!/^[0-9a-f]{40,64}$/.test(String(v))) throw new HttpError(400, 'bad commit');
        return String(v);
      };
      return repoOf(b).changedSubmodules(rev(b.from), rev(b.to));
    },
    stashPush: async (b) => repoOf(b).stashPush(b.message ?? '', !!b.keepIndex, b.includeUntracked !== false),
    stashApply: async (b) => repoOf(b).stashApply(b.index, !!b.pop),
    stashDrop: async (b) => repoOf(b).stashDrop(b.index),
    stashBranch: async (b) => repoOf(b).stashBranch(refNames([b.name])[0], Math.max(0, Math.floor(Number(b.index) || 0))),
    config: async (b) => ({ value: await repoOf(b).config(b.key) }),
    setConfig: async (b) => repoOf(b).setConfig(b.key, b.value),
    logPage: async (b) => repoOf(b).logPage(b.skip ?? 0, b.limit ?? 300, safeRevs(b.revs)),
    searchLog: async (b) => repoOf(b).searchLog(String(b.q ?? '').slice(0, 500), safeRevs(b.revs), Math.min(Math.max(1, Number(b.limit) || 300), 5000), Math.min(Math.max(1, Number(b.maxScan) || 200000), 1000000)),
    logFile: async (b) => {
      if (b.from !== undefined && !/^[0-9a-f]{40,64}$/.test(String(b.from))) throw new HttpError(400, 'bad revision');
      return repoOf(b).logFile(b.file, b.limit ?? 200, b.from ?? 'HEAD');
    },
    fileAt: async (b) => ({ content: await repoOf(b).fileAt(b.rev, b.file) }),
    submodules: async (b) => repoOf(b).submodules(),
    submoduleChanges: async (b) => repoOf(b).submoduleChanges(),
    submoduleSync: async (b) => repoOf(b).submoduleSync(),
    submoduleCommits: async (b) => {
      if (!safeRelPath(String(b.sub))) throw new HttpError(400, 'bad submodule path');
      return repoOf(b).submoduleCommits(String(b.sub), (b.shas ?? []).filter((s: unknown) => typeof s === 'string' && /^[0-9a-f]{4,64}$/.test(s)));
    },
    submoduleRange: async (b) => {
      if (!safeRelPath(String(b.sub))) throw new HttpError(400, 'bad submodule path');
      const sha = (v: unknown) => (typeof v === 'string' && /^[0-9a-f]{4,64}$/.test(v) ? v : '');
      return repoOf(b).submoduleRange(String(b.sub), sha(b.before), sha(b.after), Math.min(Math.max(1, Number(b.limit) || 100), 1000));
    },
    submoduleUpdate: async (b) => {
      const r = repoOf(b);
      return longOp(`Updating submodules${b.paths?.length ? ` (${b.paths.length})` : ''}`, (p) => r.submoduleUpdate(b.paths, !!b.recursive, p), r.dir);
    },
    /** this repository's own connection setting, the one it inherits, and what applies */
    authInfo: async (b) => {
      const dir = repoOf(b).dir;
      const repos = loadRepos();
      const own = repos.find((r) => r.path === dir)?.auth ?? null;
      const inherited = resolveAuth(repos.filter((r) => r.path !== dir), dir);
      const effective = own ?? inherited?.auth ?? null;
      const describe = effective && effective.kind !== 'default' ? (effective.kind === 'ssh' ? `SSH key ${effective.key}` : `account ${effective.account}`) : 'system default (ssh-agent, ~/.ssh/config, credential helpers)';
      return { own, inherited: inherited ? { auth: inherited.auth, from: inherited.from, name: path.basename(inherited.from) } : null, describe, sshDir: sshDir() };
    },
    /** set (or clear: null) this repository's connection; registers the folder if it is not known yet */
    setAuth: async (b) => {
      const dir = repoOf(b).dir;
      const auth = checkAuth(b.auth);
      const list = loadRepos();
      const at = list.findIndex((r) => r.path === dir);
      if (at >= 0) list[at] = { ...list[at], auth: auth ?? undefined };
      else list.push({ path: dir, name: path.basename(dir), workspace: 'work', lastOpened: Date.now(), auth: auth ?? undefined });
      saveRepos(list);
      return { ok: true };
    },
    /** try a connection (the saved one, or one being chosen) against a remote, read-only */
    testAuth: async (b) => {
      const r = repoOf(b);
      const remote = String(b.remote ?? 'origin');
      if (!/^[A-Za-z0-9._\/-]+$/.test(remote) || remote.startsWith('-')) throw new HttpError(400, 'bad remote');
      const net = 'auth' in b ? await netAuthOf(checkAuth(b.auth), path.basename(r.dir)) : undefined;
      return { ...(await r.testConnection(remote, net)), describe: net === undefined ? 'saved setting' : net?.describe ?? 'system default' };
    },
    addRemote: async (b) => repoOf(b).addRemote(b.name, b.url),
    setRemoteUrl: async (b) => repoOf(b).setRemoteUrl(b.name, b.url),
    renameRemote: async (b) => {
      if (!/^[A-Za-z0-9._\/-]+$/.test(String(b.newName)) || String(b.newName).startsWith('-')) throw new HttpError(400, 'bad remote name');
      return repoOf(b).renameRemote(String(b.oldName), String(b.newName));
    },
    removeRemote: async (b) => repoOf(b).removeRemote(b.name),
    pruneRemote: async (b) => repoOf(b).pruneRemote(b.name),
    pushTag: async (b) => {
      const r = repoOf(b);
      // names git cannot read as options
      const remote = remoteName(b.remote ?? 'origin');
      const tag = refNames([b.tag])[0];
      return longOp(`Pushing tag ${tag}`, async () => r.pushTag(remote, tag), r.dir);
    },
    checkoutDetached: async (b) => repoOf(b).checkoutDetached(b.sha),
    appendIgnore: async (b) => repoOf(b).appendIgnore(b.pattern),
    globalConfig: async (b) => ({ value: await repoOf(b).globalConfig(b.key) }),
    setGlobalConfig: async (b) => repoOf(b).setGlobalConfig(b.key, b.value),
    // long operations
    fetch: async (b) => {
      const r = repoOf(b);
      const remote = b.remote && b.remote !== '--all' ? remoteName(b.remote) : '--all';
      return longOp(`Fetching ${remote === '--all' ? 'all remotes' : remote}`, (p) => r.fetch(remote, b.prune !== false, p, { tags: !!b.tags }), r.dir);
    },
    /**
     * The fetch of a repository whose tab opens: every remote, light (see Repo.backgroundFetch), outside the action
     * queue. One already under way is joined; none starts without a remote, or while a long operation of the
     * repository (a fetch, pull or push the user asked for) waits or runs — that one brings the news anyway.
     */
    autoFetch: async (b) => {
      const r = repoOf(b);
      if (!(await r.hasRemotes())) return { skipped: 'no remote' };
      const cur = bgFetches.get(r.dir);
      if (cur) return { opId: cur.opId };
      if (queueFor(r.dir).items.some((i) => i.opId)) return { skipped: 'busy' };
      const op = startOp(`Background fetch: ${path.basename(r.dir)}`, (p) => r.backgroundFetch(b.prune !== false, p), undefined, { repo: r.dir });
      const entry = { opId: op.opId, done: op.done };
      bgFetches.set(r.dir, entry);
      void op.done.finally(() => bgFetches.get(r.dir) === entry && bgFetches.delete(r.dir));
      return { opId: op.opId };
    },
    /** what a fetch changes, without the status: refs, HEAD, remotes and the first page of history */
    refsSnapshot: async (b) => repoOf(b).refsSnapshot(b.limit ?? 300),
    /** widen a narrow (--single-branch) clone: follow and fetch every branch of the remote */
    followAllBranches: async (b) => {
      const r = repoOf(b);
      const remote = b.remote === undefined || b.remote === null ? undefined : String(b.remote);
      if (remote !== undefined && (!/^[A-Za-z0-9._\/-]+$/.test(remote) || remote.startsWith('-'))) throw new HttpError(400, 'bad remote');
      return longOp(`Fetching every branch${remote ? ` of ${remote}` : ''}`, (p) => r.followAllBranches(remote, p), r.dir);
    },
    /** complete a shallow clone: the history `clone --depth` left out */
    unshallow: async (b) => {
      const r = repoOf(b);
      const remote = b.remote === undefined || b.remote === null ? undefined : String(b.remote);
      if (remote !== undefined && (!/^[A-Za-z0-9._\/-]+$/.test(remote) || remote.startsWith('-'))) throw new HttpError(400, 'bad remote');
      return longOp(`Fetching the full history${remote ? ` from ${remote}` : ''}`, (p) => r.unshallow(remote, b.allBranches !== false, p), r.dir);
    },
    pull: async (b) => {
      const r = repoOf(b);
      const strategy = b.strategy === 'rebase' || b.strategy === 'ff' ? b.strategy : 'merge';
      const remote = b.remote ? remoteName(b.remote) : undefined;
      const branch = remote && b.branch ? refNames([b.branch])[0] : undefined;
      return longOp(`Pulling${branch ? ` ${remote}/${branch}` : ''} (${strategy})`, (p) => r.withRollback(() => r.pull(strategy, p, { remote, branch, autostash: !!b.autostash, tags: !!b.tags, prune: b.prune !== false })), r.dir);
    },
    push: async (b) => {
      const r = repoOf(b);
      const remote = b.remote ? remoteName(b.remote) : undefined;
      const branch = b.branch ? refNames([b.branch])[0] : undefined;
      const remoteBranch = b.remoteBranch ? refNames([b.remoteBranch])[0] : undefined;
      const to = remote && branch ? ` to ${remote}/${remoteBranch ?? branch}` : '';
      return longOp(`Pushing ${branch ?? 'current branch'}${to}`, (p) => r.push({ remote, branch, remoteBranch, force: !!b.force, tags: !!b.tags, setUpstream: !!b.setUpstream }, p), r.dir);
    },
    /** a branch that is not checked out, fast-forwarded to the branch it tracks */
    pullBranch: async (b) => {
      const r = repoOf(b);
      const branch = refNames([b.branch])[0];
      return longOp(`Pulling into ${branch}`, (p) => r.fastForwardBranch(branch, p), r.dir);
    },
    /** stash, pull, push, put the changes back (the current branch); fast-forward or push (another one) */
    syncBranch: async (b) => {
      const r = repoOf(b);
      const branch = refNames([b.branch])[0];
      const strategy = b.strategy === 'rebase' || b.strategy === 'ff' ? b.strategy : 'merge';
      return longOp(`Syncing ${branch}`, (p) => r.syncBranch(branch, strategy, p), r.dir);
    },
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // only the Prong UI may call the engine: see origin.ts (no wildcard CORS, loopback Host only)
    const verdict = checkIncoming(req);
    if (!verdict.ok) {
      log(`refused ${req.method} ${url.pathname}: ${verdict.reason}`);
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `Forbidden: ${verdict.reason}` }));
      return;
    }
    if (verdict.allowOrigin) {
      res.setHeader('Access-Control-Allow-Origin', verdict.allowOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, range');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? null));
    };
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        const v = await runGit(['--version'], { cwd: homedir(), allowFail: true });
        // ui: 'static' when the engine serves the interface (desktop app), 'dev' behind a Metro dev server.
        // engineStale: the sources' server/ is newer than this engine — the app must be rebuilt for it to run.
        // canRestart: this is the desktop app, which can build itself and restart into the build; newerBuild: a
        // build of the sources newer than this run is there (macos/build.sh ran since): a restart runs it
        const sources = expandHome(String(loadSettings().agent.sourcesPath ?? ''));
        return json(200, {
          ok: true,
          git: v.stdout.trim(),
          version: '0.1.0',
          ui: WEB_DIR ? 'static' : 'dev',
          uiBuild: WEB_DIR && currentUiBuild(WEB_DIR) ? 'agent' : 'factory',
          engineStale: engineOlderThanSources(sources),
          canRestart: !!runningBundle() || !!process.env.PRONG_APP_BUILD_CMD,
          newerBuild: newerBuildOnDisk(sources),
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      // what the start screen lists: the hidden ones left out, each with the branch it is on
      if (req.method === 'GET' && url.pathname === '/api/repos') return json(200, loadRepos().filter((r) => !r.hidden).map((r) => ({ ...r, branch: headBranch(r.path) })));
      if (req.method === 'GET' && url.pathname === '/api/workspaces') return json(200, loadWorkspaces());
      if (req.method === 'GET' && url.pathname === '/api/session') return json(200, loadSession());
      if (req.method === 'GET' && url.pathname === '/api/settings') return json(200, loadSettings());
      if (req.method === 'GET' && url.pathname === '/api/ssh/keys') return json(200, await listSshKeys());
      if (req.method === 'GET' && url.pathname === '/api/accounts') return json(200, readState<any[]>('accounts.json', []));
      // whether each account's sign-in still works (renewed on the way when it can be): shown by the start screen,
      // Accounts and Clone instead of an "ok" that checks nothing
      if (req.method === 'GET' && url.pathname === '/api/accounts/check') {
        const out: Record<string, { state: 'ok' | 'expired' | 'error'; message?: string }> = {};
        await Promise.all(
          readState<any[]>('accounts.json', []).map(async (acc) => {
            try {
              await asAccount(acc, (token) => github.validateToken(acc.host, token));
              out[acc.id] = { state: 'ok' };
            } catch (e) {
              const message = String((e as Error)?.message ?? e);
              out[acc.id] = { state: /sign in again/i.test(message) ? 'expired' : 'error', message };
            }
          }),
        );
        return json(200, out);
      }
      if (req.method === 'GET' && url.pathname === '/api/agent/check') return json(200, await checkClaude(loadSettings().agent.cliPath, { signIn: true }));
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/blob') {
        // a file at a revision (or the working copy), with byte ranges for <video>/<audio>
        const repo = expandHome(url.searchParams.get('repo') ?? '');
        const file = url.searchParams.get('file') ?? '';
        const rev = url.searchParams.get('rev') ?? WORKTREE;
        if (!repo || !Repo.isRepo(repo)) throw new HttpError(400, `Not a git repository: ${repo}`);
        if (!safeRelPath(file)) throw new HttpError(400, 'Bad path');
        const blob = await new Repo(repo).materializeBlob(rev, file).catch((e) => {
          throw e instanceof LfsNotDownloaded ? new HttpError(404, e.message) : e;
        });
        if (!blob) throw new HttpError(404, `${file} does not exist at ${rev}`);
        // a repository's file, not Prong's: opened by itself (an SVG with a script) it runs in a sandbox of its own,
        // never as a page of the engine (an <img> runs no scripts either way)
        serveFile(req, res, blob.path, mimeOf(file), { 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/fileicon') {
        const icon = await systemFileIcon(url.searchParams.get('ext') ?? '');
        if (!icon) return json(404, { error: 'no system icon' });
        res.writeHead(200, { 'content-type': icon.mime, 'cache-control': 'private, max-age=604800', 'content-length': icon.data.length });
        res.end(icon.data);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/avatar') {
        if (!loadSettings().avatars) return json(404, { error: 'avatars disabled' });
        const a = await getAvatar(url.searchParams.get('email') ?? '');
        if (!a.data) return json(404, { error: 'no avatar' });
        res.writeHead(200, { 'content-type': a.mime, 'cache-control': 'private, max-age=86400', 'content-length': a.data.length });
        res.end(a.data);
        return;
      }
      // a file attached to an agent message: its bytes are the body (name and type in the query), not JSON
      if (req.method === 'POST' && url.pathname === '/api/agent/attachments') {
        try {
          return json(200, await saveAttachment(req, url.searchParams.get('name') ?? '', String(url.searchParams.get('mime') ?? 'application/octet-stream').slice(0, 100)));
        } catch (e: any) {
          throw new HttpError(e?.status ?? 400, e?.message ?? String(e));
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/agent/attachment') {
        const full = attachmentPath(url.searchParams.get('f') ?? '');
        if (!full) return json(404, { error: 'no such attachment' });
        // shown in the chat as an <img>; opened by itself, a file of the user's runs in a sandbox, never as a page of the engine
        serveFile(req, res, full, mimeOf(full), { 'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff' });
        return;
      }
      // the chat the instance before this one handed over when it restarted into a new build: given back once
      if (req.method === 'GET' && url.pathname === '/api/app/handoff') return json(200, takeHandoff());
      const body = req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' ? await readJson(req) : {};
      // the agent's setup: Claude Code's installer, then its sign-in, each in a terminal window the user watches
      if (req.method === 'POST' && url.pathname === '/api/agent/setup') {
        const step = String(body.step ?? '');
        if (step === 'install') await installClaude();
        else if (step === 'signin') {
          const found = await checkClaude(loadSettings().agent.cliPath);
          if (!found.ok || !found.path) throw new HttpError(400, 'Claude Code is not installed yet: install it first.');
          await signInClaude(found.path);
        } else throw new HttpError(400, `Unknown setup step "${step}"`);
        return json(200, { ok: true });
      }
      if (req.method === 'PUT' && url.pathname === '/api/session') {
        // tabs and branch filters for the next launch: a plain object of bounded size
        if (!body || typeof body !== 'object' || Array.isArray(body) || JSON.stringify(body).length > 512 * 1024) return json(400, { error: 'bad session' });
        saveSession(body);
        return json(200, { ok: true });
      }
      if (req.method === 'PUT' && url.pathname === '/api/workspaces') {
        saveWorkspaces(body as Workspace[]);
        const ids = new Set((body as Workspace[]).map((w) => w.id));
        saveRepos(loadRepos().map((r) => (r.workspaces?.some((w) => !ids.has(w)) ? { ...r, workspaces: r.workspaces.filter((w) => ids.has(w)) } : r)));
        return json(200, loadWorkspaces());
      }
      if (req.method === 'PUT' && url.pathname === '/api/settings') {
        // the tests' stand-in for Claude Code never becomes the agent of a real Prong (it answers without doing
        // anything); only an engine started for tests (PRONG_TEST_MODE) accepts it
        if (isTestAgent(body?.agent?.cliPath) && !process.env.PRONG_TEST_MODE) throw new HttpError(400, 'That is the test stand-in for Claude Code, not an agent. Leave the path empty to use the installed claude.');
        const cur = loadSettings();
        saveSettings({ ...cur, ...body, agent: { ...cur.agent, ...(body.agent ?? {}) }, ui: { ...cur.ui, ...(body.ui ?? {}) } });
        return json(200, loadSettings());
      }
      if (req.method === 'POST' && url.pathname === '/api/scan') {
        const root = expandHome(String(body.path ?? ''));
        const found = scanRepos(root, body.depth ?? 3);
        if (body.register) {
          // membership follows the scan: every entry under this root is in the scanning workspace iff the scan
          // found it; entries nobody scans any more and nobody opened or pinned are dropped
          const inRoot = (p: string) => isInside(root, p, true);
          const ws = String(body.workspace ?? 'work');
          const top = new Set(found.filter((f) => !f.nested).map((f) => f.path));
          const list = loadRepos()
            .map((r) => {
              if (!inRoot(r.path)) return r;
              const set = new Set(r.workspaces ?? []);
              // a workspace it was moved out of does not take it back
              if (top.has(r.path) && !(r.excluded ?? []).includes(ws)) set.add(ws);
              else set.delete(ws);
              return { ...r, workspaces: [...set] };
            })
            .filter((r) => !(inRoot(r.path) && !top.has(r.path) && (r.workspaces ?? []).length === 0 && !r.lastOpened && !r.pinned && !r.auth && (r.workspace === ws || !r.workspace)));
          const known = new Set(list.map((r) => r.path));
          const fresh = found.filter((f) => !known.has(f.path) && !f.nested).map((f) => ({ path: f.path, name: f.name, workspace: ws, workspaces: [ws], lastOpened: 0 }));
          saveRepos([...list, ...fresh]);
        }
        return json(200, found);
      }
      if (req.method === 'POST' && url.pathname === '/api/system/open') {
        await openWith(String(body.app ?? ''), expandHome(String(body.path ?? '')));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/system/reveal') {
        await reveal(expandHome(String(body.path ?? '')));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/system/terminal') {
        await openTerminal(String(body.app ?? loadSettings().terminal), expandHome(String(body.path ?? '')));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/system/which') return json(200, { path: await which(String(body.bin ?? '')) });
      if (req.method === 'POST' && url.pathname === '/api/ssh/generate') return json(200, await generateSshKey(String(body.name), body.type ?? 'ed25519', String(body.passphrase ?? ''), String(body.comment ?? '')));
      if (req.method === 'POST' && url.pathname === '/api/ssh/agentAdd') {
        await addKeyToAgent(String(body.name), body.keychain !== false);
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/ssh/test') {
        const host = String(body.host ?? 'github.com');
        return json(200, longOp(`Testing ssh to ${host}`, async (p) => {
          const r = await testSsh(host, (l) => p(l, null));
          if (!r.ok) throw new Error(r.output || 'no greeting from the host');
        }));
      }
      if (url.pathname === '/api/accounts' && req.method === 'POST') {
        const host = String(body.host ?? 'github.com');
        const token = String(body.token ?? '');
        const info = await github.validateToken(host, token);
        const id = `${host}:${info.login}`;
        await setSecret(id, token);
        const list = readState<any[]>('accounts.json', []).filter((a) => a.id !== id);
        const entry = { id, host, login: info.login, name: info.name, avatar: info.avatar, orgs: info.orgs };
        writeJson('accounts.json', [...list, entry]);
        return json(200, entry);
      }
      if (url.pathname === '/api/accounts' && req.method === 'DELETE') {
        await deleteSecret(String(body.id));
        writeJson('accounts.json', readState<any[]>('accounts.json', []).filter((a) => a.id !== body.id));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/github/')) {
        const op = url.pathname.slice('/api/github/'.length);
        const acc = readState<any[]>('accounts.json', []).find((a) => a.id === body.accountId);
        // Prong's own app on github.com unless the user set theirs (GitHub Enterprise needs one)
        const deviceClient = () => {
          const host = String(body.host ?? 'github.com');
          const id = github.clientIdFor(host, String(body.clientId || loadSettings().githubClientId || ''));
          if (!id) throw new HttpError(400, `Signing in to ${host} in the browser needs an OAuth app of that server: put its client id under Preferences → GitHub, or sign in with a token.`);
          return id;
        };
        if (op === 'deviceStart') return json(200, await github.deviceStart(deviceClient(), body.host));
        if (op === 'devicePoll') {
          const clientId = deviceClient();
          const r = await github.devicePoll(clientId, String(body.deviceCode), body.host);
          if (r.access_token) {
            const host = String(body.host ?? 'github.com');
            const info = await github.validateToken(host, r.access_token);
            const id = `${host}:${info.login}`;
            await setSecret(id, serializeStored(storedFrom(r, clientId, Date.now())));
            const entry = { id, host, login: info.login, name: info.name, avatar: info.avatar, orgs: info.orgs };
            writeJson('accounts.json', [...readState<any[]>('accounts.json', []).filter((a) => a.id !== id), entry]);
            return json(200, { done: true, account: entry });
          }
          return json(200, { done: false, error: r.error });
        }
        if (!acc) throw new HttpError(400, 'Unknown account');
        if (op === 'repos') return json(200, await asAccount(acc, (token) => github.listRepos(acc.host, token, body.page ?? 1)));
        if (op === 'addKey') return json(200, await asAccount(acc, (token) => github.addSshKey(acc.host, token, String(body.title), String(body.key))));
        // what the sign-in can see: a GitHub App's token reaches public repositories and those where the app is
        // installed, so an organization's private ones are missing until it is installed there
        if (op === 'access')
          return json(
            200,
            await asAccount(acc, async (token) => {
              const kind = token.startsWith('ghu_') ? 'app' : token.startsWith('gho_') ? 'oauth' : /^(ghp_|github_pat_)/.test(token) ? 'pat' : 'unknown';
              const installations = kind === 'app' ? await github.userInstallations(acc.host, token).catch(() => []) : [];
              return { kind, installations };
            }),
          );
        throw new HttpError(404, `Unknown github op ${op}`);
      }
      // ---------- Prong's own sources: agent versions and the interface build ----------
      if (req.method === 'POST' && url.pathname.startsWith('/api/app/')) {
        const op = url.pathname.slice('/api/app/'.length);
        if (op === 'factory') {
          resetUiToFactory();
          emit({ opId: 'ui', label: 'Interface reset to factory', event: 'ui-updated', done: true });
          return json(200, { ok: true });
        }
        const sources = expandHome(String(body.sources ?? loadSettings().agent.sourcesPath ?? ''));
        if (op === 'restart') {
          // the chat goes over first: the window is gone a moment after this answer
          saveHandoff(body.handoff);
          const bundle = runningBundle();
          if (!bundle) {
            // a dev run (or the tests): nothing to quit here, the page reloads into whatever serves it
            emit({ opId: 'app', label: 'Restarting Prong', event: 'app-restarting', done: true });
            return json(200, { ok: true, restarting: false });
          }
          const shell = shellPid(bundle);
          if (!shell) throw new HttpError(409, 'This engine was not started by the Prong window: quit Prong and open it again');
          const target = sources && existsSync(builtBundle(sources)) ? builtBundle(sources) : bundle;
          // what has to finish first (a pull, an LFS download): the restart waits for it, the page says so
          const waitingFor = Object.values(allQueues()).flatMap((items) => items.filter((i) => i.state === 'running').map((i) => i.label));
          emit({ opId: 'app', label: 'Restarting Prong', event: 'app-restarting', done: true });
          scheduleRestart(target, shell, () => running.size === 0);
          return json(200, { ok: true, restarting: true, target, waiting: running.size, waitingFor });
        }
        if (!sources) throw new HttpError(400, 'No app sources folder configured');
        const app = new AppSources(sources);
        if (op === 'build') {
          // the agent built it itself (or nothing changed since): only the restart is left
          if (body.ifNeeded && !buildOutdated(sources)) return json(200, { opId: null, skipped: 'the build is up to date' });
          return json(200, longOp('Building Prong', (p, signal) => buildApp(sources, (l) => p(l, null), signal)));
        }
        if (op === 'prepare') return json(200, { before: await app.prepare() });
        if (op === 'record') return json(200, await app.record(String(body.message ?? 'agent change'), body.before ?? {}));
        if (op === 'revert') return json(200, { sha: await app.revert(String(body.sha)) });
        if (op === 'versions') return json(200, await app.versions());
        if (op === 'diff') return json(200, { diff: await app.diff(String(body.sha ?? '')) });
        if (op === 'rebuild') {
          if (!WEB_DIR) return json(200, { opId: null, skipped: 'the interface is served by a dev server, which reloads by itself' });
          return json(
            200,
            longOp('Rebuilding the interface', async (p, signal) => {
              await buildUi(app.dir, (l) => p(l, null), signal);
              // every open window reloads into the new build
              emit({ opId: 'ui', label: 'Interface rebuilt', event: 'ui-updated', done: true });
            }),
          );
        }
        throw new HttpError(404, `Unknown app op ${op}`);
      }
      if (req.method === 'POST' && url.pathname === '/api/ops/cancel') {
        const ctl = running.get(String(body.opId ?? ''));
        if (!ctl) return json(404, { error: 'No such running operation' });
        ctl.abort();
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/run') {
        const settings = loadSettings();
        if (isTestAgent(settings.agent.cliPath) && !process.env.PRONG_TEST_MODE)
          throw new HttpError(400, 'The agent is set to the test stand-in (tools/fake-claude.sh), which does nothing. Clear the Claude Code path in Settings → Agent.');
        const cwd = expandHome(String(body.cwd ?? ''));
        if (!existsSync(cwd)) throw new HttpError(400, `No such directory: ${cwd}`);
        const result: { text: string } = { text: '' };
        const mode = body.mode === 'app' ? 'app' : 'repo';
        // in a repository the agent's git fetch / push / ls-remote sign in as Prong's do (its SSH key or account)
        const auth = mode === 'repo' && Repo.isRepo(cwd) && Repo.auth ? await Repo.auth(cwd) : null;
        const env = gitEnvOf(auth);
        // the files attached to the message: by their stored names, told to the agent by path, readable by it
        const attached = strings(body.attachments, 20).map(attachmentPath).filter((x): x is string => !!x);
        const prompt = String(body.prompt ?? '') + attachmentsNote(attached);
        const op = longOp(`Agent: ${String(body.prompt ?? '').slice(0, 40)}`, async (p, signal) => {
          const r = await runAgent({ prompt, addDir: attached.length ? attachDir() : undefined, cwd, mode, model: body.model || settings.agent.model || undefined, cliPath: settings.agent.cliPath, apply: body.apply !== false, full: settings.agent.fullAccess !== false, resume: body.resume ? String(body.resume) : undefined, env, connection: auth?.describe, signal, onEvent: (e) => p(`${e.type}:${e.text}`, null) });
          result.text = r.text;
          p(`result:${JSON.stringify({ text: r.text, costUsd: r.costUsd, sessionId: r.sessionId })}`, 1);
        });
        return json(200, op);
      }
      // the error window's few words on what went wrong: read-only, a fast model, not in the repository's queue (it
      // must not wait behind the operation that failed); its label starts with "Explaining:", which the app routes
      if (req.method === 'POST' && url.pathname === '/api/agent/explain') {
        const settings = loadSettings();
        if (isTestAgent(settings.agent.cliPath) && !process.env.PRONG_TEST_MODE) throw new HttpError(400, 'The agent is set to the test stand-in (tools/fake-claude.sh). Clear the Claude Code path in Settings → Agent.');
        const repo = expandHome(String(body.repo ?? ''));
        const cwd = repo && existsSync(repo) ? repo : homedir();
        const language = String(body.language ?? '').replace(/[^\p{L} ()-]/gu, '').slice(0, 40) || 'English';
        const title = String(body.title ?? '').slice(0, 500);
        const op = longOp(`Explaining: ${title.slice(0, 60)}`, async (p, signal) => {
          const r = await explainProblem({ title, detail: String(body.detail ?? '').slice(0, 50000), context: body.context ? String(body.context).slice(0, 2000) : undefined, cwd, language, cliPath: settings.agent.cliPath, signal, onEvent: (e) => p(`${e.type}:${e.text}`, null) });
          p(`result:${JSON.stringify({ text: r.text, costUsd: r.costUsd })}`, 1);
        });
        return json(200, op);
      }
      if (req.method === 'POST' && url.pathname === '/api/repos/open') {
        const p = expandHome(String(body.path ?? ''));
        if (!Repo.isRepo(p)) throw new HttpError(400, `Not a git repository: ${p}`);
        const prev = loadRepos().find((r) => r.path === p);
        const list = loadRepos().filter((r) => r.path !== p);
        const ws = body.workspace ?? prev?.workspace ?? 'work';
        // opened again: listed again (a "Remove from list" is undone), in the workspace it is opened from
        const entry: KnownRepo = { ...(prev ?? {}), path: p, name: path.basename(p), workspace: ws, lastOpened: Date.now(), hidden: undefined, excluded: prev?.excluded?.filter((w) => w !== ws) };
        saveRepos([entry, ...list]);
        return json(200, entry);
      }
      if (req.method === 'POST' && url.pathname === '/api/repos/move') {
        const p = expandHome(String(body.path ?? ''));
        const ws = String(body.workspace ?? 'work');
        // `from`: the workspace it is taken out of; when that workspace's scan lists it, the scan stops listing it
        // there (it used to stay, the move looked like it did nothing)
        const from = body.from ? String(body.from) : null;
        saveRepos(
          loadRepos().map((r) => {
            if (r.path !== p) return r;
            const out = from && from !== ws;
            const excluded = [...new Set([...(r.excluded ?? []), ...(out ? [from] : [])])].filter((w) => w !== ws);
            return { ...r, workspace: ws, workspaces: out ? (r.workspaces ?? []).filter((w) => w !== from) : r.workspaces, excluded: excluded.length ? excluded : undefined };
          }),
        );
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/repos/pin') {
        const p = expandHome(String(body.path ?? ''));
        saveRepos(loadRepos().map((r) => (r.path === p ? { ...r, pinned: body.pinned ? true : undefined } : r)));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/repos/forget') {
        const p = expandHome(String(body.path ?? ''));
        // one a workspace's scan lists would be added again by the next scan: it stays, hidden, until it is opened
        // again or no scan finds it any more
        saveRepos(loadRepos().flatMap((r) => (r.path !== p ? [r] : (r.workspaces ?? []).length ? [{ path: r.path, name: r.name, workspace: r.workspace, workspaces: r.workspaces, lastOpened: 0, hidden: true }] : [])));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/repos/init') {
        const p = expandHome(String(body.path ?? ''));
        mkdirSync(p, { recursive: true });
        await Repo.init(p);
        return json(200, { path: p });
      }
      if (req.method === 'POST' && url.pathname === '/api/repos/clone') {
        const dir = expandHome(String(body.dir ?? ''));
        const cloneUrl = cloneAddress(body.url);
        const name = body.name ? String(body.name).trim() : path.basename(cloneUrl.replace(/\/+$/, '')).replace(/\.git$/, '').replace(/^.*:/, '');
        // one folder inside the parent folder
        if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new HttpError(400, `Not a folder name: "${name}"`);
        const dest = slashPath(path.join(dir, name));
        if (existsSync(dest)) throw new HttpError(400, `Already exists: ${dest}`);
        // the connection chosen in the dialog; otherwise that of a registered folder it lands in
        const auth = 'auth' in body ? checkAuth(body.auth) : null;
        const net = auth ? await netAuthOf(auth, name) : Repo.auth ? await Repo.auth(dest) : null;
        const op = longOp(`Cloning ${name}`, async (p) => {
          await Repo.clone(cloneUrl, dest, !!body.recursive, p, net, { partial: !!body.partial });
          // fetch, pull and push of the new repository (and its submodules) sign in the same way from now on
          const list = loadRepos().filter((r) => r.path !== dest);
          saveRepos([{ path: dest, name, workspace: body.workspace ?? 'work', lastOpened: Date.now(), ...(auth && auth.kind !== 'default' ? { auth } : {}) }, ...list]);
        });
        return json(200, { ...op, path: dest });
      }
      // the connection the user's other repositories of that owner use (homescapes for Playrix/township): no network
      if (req.method === 'POST' && url.pathname === '/api/repos/cloneHint') return json(200, await cloneHint(cloneAddress(body.url)));
      // can the address be read with this connection? read-only, before cloning
      if (req.method === 'POST' && url.pathname === '/api/repos/cloneTest') {
        const auth = checkAuth(body.auth);
        const net = auth ? await netAuthOf(auth, 'clone') : null;
        return json(200, { ...(await Repo.testClone(cloneAddress(body.url), net)), describe: net?.describe ?? 'system default' });
      }
      if (req.method === 'GET' && url.pathname === '/api/queue') return json(200, allQueues());
      if (req.method === 'POST' && url.pathname === '/api/queue/cancel') return json(200, { cancelled: cancelQueued(Number(body.id)) });
      const m = url.pathname.match(/^\/api\/repo\/(\w+)$/);
      if (req.method === 'POST' && m) {
        const op = OPS[m[1]];
        if (!op) throw new HttpError(404, `Unknown op ${m[1]}`);
        // whatever changes the repository waits its turn (and for other git processes' lock files)
        const queued = !UNQUEUED.has(m[1]);
        const result = queued ? await queueFor(repoOf(body).dir).run(opLabel(m[1], body), () => op(body)) : await op(body);
        return json(200, result === undefined ? { ok: true } : result);
      }
      if (req.method === 'GET' && WEB_DIR && !url.pathname.startsWith('/api/')) {
        // the agent's latest interface build when there is one, the factory build otherwise
        const web = currentUiBuild(WEB_DIR) ?? WEB_DIR;
        const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
        let file = path.resolve(web, rel || 'index.html');
        if (!file.startsWith(web)) throw new HttpError(403, 'Forbidden');
        if (!existsSync(file) || statSync(file).isDirectory()) file = path.join(web, 'index.html');
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
        createReadStream(file).pipe(res);
        return;
      }
      throw new HttpError(404, 'Not found');
    } catch (err: any) {
      const status = err instanceof HttpError ? err.status : 500;
      log(`${req.method} ${url.pathname} → ${status}: ${err?.message}`);
      json(status, { error: err?.message ?? String(err) });
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  return { server, emit, OPS };
}

function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
