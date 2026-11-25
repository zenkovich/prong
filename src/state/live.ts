/**
 * Live repositories: the same store actions as the mock, but executed by the local git engine
 * (`prong/server`) through `GitClient`. Every mutation re-reads the repository snapshot; diffs and
 * commit files are loaded lazily when selected.
 */
import { Platform } from 'react-native';
import { classifyAgentTarget, mentionsTarget, RETARGET_MARKER } from '../agent/classify';
import { statusFromEvent } from '../agent/status';
import { partialHunk } from '../git/lineStaging';
import { CONTEXT_STEP, coversWholeFile, diffLines } from '../git/diffContext';
import { filterRevs } from '../components/branchFilter';
import { remoteTwin } from '../components/branchNames';
import type { BlobSide, LfsPick, UiSettings } from '../git/GitClient';
import { GhRepo, HttpGitClient, OpEvent, RebaseTodoItem, ServerSettings, Submodule, SwitchOptions } from '../git/GitClient';
import { Commit, ConflictChoice, FetchOptions, FileChange, GitHubAccount, Hunk, PullOptions, PushOptions, QueueItem, RepoAuth, RepoInfo, SavedSession, Sha, SshKey, Workspace } from '../git/types';
import { AgentAttachment, AgentMessage, AppVersion } from '../agent/types';
import { applyUiPrefs, Area, cancelMockOp, patchErrorExplain, closeDialog, confirm, DEFAULT_COLLAPSED_GROUPS, ErrorEntry, findCommit, openAgentChat, UndoEntry, finishAgentRun, getState, nextRevealNonce, openDialog, openRepo, RebaseTodo, RepoState, Section, setState, subscribe, toast, updateAgent, updateRepo } from './store';
import { keyLabel, PHRASES } from '../ui/platform';

export const client = new HttpGitClient();

/** Undo's shortcut as the system writes it (⌘Z on a Mac, Ctrl+Z elsewhere), for the confirmations that name it */
const UNDO_KEY = keyLabel('⌘Z');

// ---------- engine status & events ----------

/**
 * Prong rebuilds its interface after every agent version, but not the git engine: the desktop app runs the copy
 * compiled into Prong.app. A change under server/ (discard, status, push…) therefore does nothing until the app is
 * built again — said in these words wherever it matters, so a working fix never looks ignored.
 */
export const ENGINE_REBUILD = 'The git engine is the copy compiled into Prong.app: a change under server/ runs once the app is rebuilt and restarted. After the agent’s own changes Prong does that by itself; otherwise press Rebuild and restart in Settings → Agent.';

let unsubscribe: (() => void) | null = null;
const opLog = new Map<string, string[]>();

export async function bootstrap() {
  try {
    const h = await client.health();
    setState({ engine: { online: !!h.ok, git: h.git ?? '', version: h.version ?? '', ui: h.ui, uiBuild: h.uiBuild, stale: h.engineStale, canRestart: !!h.canRestart } });
    // the engine inside the app is older than the sources: the agent's fixes to git's side are not running yet
    if (h.engineStale) toast('The engine is older than the sources', 'info', ENGINE_REBUILD);
    // Prong has just restarted into a new build of itself: the chat the instance before handed over comes back
    // (said last: the status line shows the newest toast)
    const handed = await client.appHandoff().catch(() => null);
    if (handed?.agent) {
      applyAgentSession(handed);
      if (handed.restarted) toast('Prong restarted', 'info', 'Running the new build: the git engine, the window and the interface.');
    }
    const known = await client.listRepos();
    setState((s) => {
      const existing = new Set(s.repos.map((r) => r.path));
      const added: RepoInfo[] = known
        .filter((k) => !existing.has(k.path))
        .map((k) => ({ id: `live:${k.path}`, name: k.name, workspace: k.workspace, workspaces: k.workspaces, path: k.path, currentBranch: k.branch ?? '', changes: 0, lastOpened: k.lastOpened, pinned: k.pinned, live: true }));
      const wsIds = new Set(s.workspaces.map((w) => w.id));
      const newWs = [...new Set(added.map((r) => r.workspace))].filter((w) => !wsIds.has(w)).map((w) => ({ id: w, name: w }));
      return { repos: [...added, ...s.repos], workspaces: [...s.workspaces, ...newWs] };
    });
    if (!unsubscribe) unsubscribe = client.events(onEvent, (up) => !up && engineLost());
    watchReturns();
    watchTabsForFetch();
    // actions that already wait (a window opened while another git process holds a lock)
    void client.queues().then((queues) => setState({ queues }), () => {});
    await syncServerState();
    if (!savedSession) savedSession = await client.loadSession().catch(() => ({}));
    await restoreTabs();
    startSessionSaving();
  } catch {
    setState({ engine: { online: false, git: '', version: '' } });
  }
}

/**
 * The engine's event stream dropped: the engine stopped (or crashed). The status panel says "engine offline" (the
 * app checks every few seconds and reconnects once it is back), and a long operation it was running is reported as
 * ended — its spinner used to turn forever.
 */
function engineLost() {
  if (!getState().engine.online) return;
  // its queues went with it (the reconnect reads them again)
  setState((s) => ({ engine: { ...s.engine, online: false }, queues: {} }));
  if (longOps.length) {
    const lost = longOps.splice(0);
    for (const o of lost) {
      opRepo.delete(o.opId);
      pendingDone.delete(o.opId);
      opLog.delete(o.opId);
      ended.add(o.opId);
      o.settle(false);
    }
    publishOps();
    for (const o of lost.filter((x) => !x.background)) toast(`${o.label}: the engine stopped`, 'error', 'Prong’s git engine went offline while this ran; whatever git had done by then stays. Check the repository once the engine is back.');
  }
}

/** the event stream's drop, for tests */
export const engineLostForTest = () => engineLost();

type ErrorAction = NonNullable<ErrorEntry['action']>;

/** the SSE handler, for tests that feed engine events */
export const handleEventForTest = (e: OpEvent) => onEvent(e);

function onEvent(e: OpEvent) {
  if (e.event === 'ui-updated') return onUiUpdated();
  if (e.event === 'app-restarting') return;
  if (appBuildOp && e.opId === appBuildOp.opId) return onAppBuildEvent(e);
  if (e.event === 'queue') return onQueue(e.repo, e.items ?? []);
  if (rebuildOp && e.opId === rebuildOp.opId) return onRebuildEvent(e);
  if (handleExplainEvent(e)) return;
  if (handleAgentEvent(e)) return;
  // one that ended, or was given up with the engine: its late events change nothing
  if (ended.has(e.opId)) return;
  const log = opLog.get(e.opId) ?? [];
  if (e.line) {
    // git redraws its progress in place ("Receiving objects:  38% (700/1842)"): one line per phase, as a terminal
    // shows it — a long fetch of a large repository sent thousands, each copied into the store and drawn
    const prev = log[log.length - 1];
    const phase = (l: string) => l.replace(/\s*\d{1,3}% \(.*$/, '');
    if (prev !== undefined && PROGRESS_LINE.test(e.line) && PROGRESS_LINE.test(prev) && phase(prev) === phase(e.line)) log[log.length - 1] = e.line;
    else log.push(e.line);
    if (log.length > OP_LOG_MAX) log.splice(0, log.length - OP_LOG_MAX);
  }
  if (e.done) {
    opLog.delete(e.opId);
    const entry = forgetOp(e.opId);
    // what still runs keeps the panel: the next long operation, else the agent
    publishOps();
    if (e.background || entry?.background) return backgroundDone(e, entry);
    // the output's tail without git's progress lines (on a large repository they are all the tail has)
    const said = log.filter((l) => !PROGRESS_LINE.test(l)).slice(-30);
    if (e.error === 'Cancelled' || e.error === 'Stopped') toast(`${e.label}: ${e.error === 'Stopped' ? 'stopped' : 'cancelled'}`, 'info');
    // a pull that stopped on conflicts did its job up to them: said as such, with git's report of them
    else if (e.error) toast(/\bCONFLICT\b/.test(e.error) ? `${e.label} stopped on conflicts` : `${e.label} failed`, 'error', said.length ? `${e.error}\n\nOutput:\n${said.join('\n')}` : e.error);
    else toast(`${e.label}: done`, 'success', said[said.length - 1]);
    // the repository the operation ran in (the user may be on another tab by now), else the one on screen
    const id = opRepo.get(e.opId) ?? liveId();
    opRepo.delete(e.opId);
    const cb = pendingDone.get(e.opId);
    pendingDone.delete(e.opId);
    // the callback sees the repository as the operation left it; Undo waits for it (a pull's entry comes last)
    const finished = (async () => {
      if (id) await refresh(id).catch(() => {});
      await cb?.(!e.error);
      return !e.error;
    })();
    if (id) {
      let set = finishing.get(id);
      if (!set) finishing.set(id, (set = new Set()));
      set.add(finished);
      void finished.finally(() => set!.delete(finished));
    }
    // Undo, waiting for this operation, goes on once its refresh and Undo entry are in
    void finished.then((ok) => entry?.settle(ok), () => entry?.settle(false));
    return;
  }
  opLog.set(e.opId, log);
  // an operation the panel did not know yet (its events came before the request's answer, or another window started it)
  let o = longOps.find((x) => x.opId === e.opId);
  const fresh = !o;
  if (!o) longOps.push((o = newOp(e.opId, e.label)));
  if (e.background && !o.background) {
    o.background = true;
    o.repo ??= repoIdOf(e.repo);
  }
  const renamed = o.label !== e.label;
  o.label = e.label;
  if (typeof e.progress === 'number') o.progress = e.progress;
  // the progress of one waiting behind the shown one redraws nothing
  if (fresh || renamed) publishOps();
  else if (o === longOps[0]) publishOps(false);
}

/** a repository's action queue changed: what waits for its turn, or for another git process's lock */
function onQueue(repo: string | undefined, items: QueueItem[]) {
  if (!repo) return;
  setState((s) => {
    const queues = { ...s.queues };
    if (items.length) queues[repo] = items;
    else delete queues[repo];
    return { queues };
  });
}

const pendingDone = new Map<string, (ok: boolean) => void | Promise<void>>();
/** "Receiving objects:  38% (700/1842)": progress, not what the operation said */
const PROGRESS_LINE = /\b\d{1,3}% \(\d+\/\d+\)/;
/** the newest lines of an operation's output that are kept (its popover, the error's "Output") */
const OP_LOG_MAX = 400;
/** the repository each long operation runs in (by op id): refreshed when it ends, whichever tab is on screen */
const opRepo = new Map<string, string>();
/**
 * The long operations under way (fetch, pull, push, clone, submodule update…), in the order they were started: they
 * do not block one another — the engine runs those of one repository one at a time, in that order (its queue), and
 * those of different repositories side by side. The status panel shows the oldest, which is the one running.
 */
interface LongOp {
  opId: string;
  label: string;
  progress: number;
  /** when it was started */
  since: number;
  /** the repository it runs in (its tab id), when started from one */
  repo?: string;
  /** nobody asked for it (the fetch of a tab that opens): no "done" notice, Undo does not wait for it */
  background?: boolean;
  /** settles once it ended and its refresh and Undo entry are in (Undo waits for it) */
  done: Promise<boolean>;
  settle: (ok: boolean) => void;
}
const longOps: LongOp[] = [];
/** operations that ended (or were given up with the engine): a late answer or event does not bring them back */
const ended = new Set<string>();
/** what the status panel says while the agent works */
const AGENT_OP_LABEL = 'Agent working';
function newOp(opId: string, label: string): LongOp {
  let settle!: (ok: boolean) => void;
  const done = new Promise<boolean>((r) => (settle = r));
  return { opId, label, progress: 0, since: Date.now(), done, settle };
}
function forgetOp(opId: string): LongOp | undefined {
  ended.add(opId);
  if (ended.size > 500) ended.delete(ended.values().next().value!);
  const i = longOps.findIndex((o) => o.opId === opId);
  return i < 0 ? undefined : longOps.splice(i, 1)[0];
}
/**
 * The status panel follows the list: the oldest long operation with its progress and output, else the agent at work.
 * `list`: the list itself changed (an operation came, went or was renamed), not only the progress of the shown one.
 */
function publishOps(list = true) {
  const o = longOps[0];
  setState({
    operation: o ? { opId: o.opId, label: o.label, progress: o.progress, log: [...(opLog.get(o.opId) ?? [])] } : agentOp ? { label: AGENT_OP_LABEL, progress: 0, log: [] } : null,
    ...(list ? { longOps: longOps.map(({ opId, label, since }) => ({ opId, label, since })) } : {}),
  });
}
/**
 * An operation of the agent or of a build is followed by its own handler: the engine announces it before the request
 * answers with its id, and that first event (taken for a fetch-like operation) leaves the list — it used to stay there,
 * showing "Building Prong" over everything and taking the agent's Stop.
 */
function claimOp(opId: string) {
  const i = longOps.findIndex((o) => o.opId === opId);
  opLog.delete(opId);
  if (i < 0) return;
  longOps.splice(i, 1)[0].settle(true);
  publishOps();
}
function track(op: { opId: string }, label: string, onDone?: (ok: boolean) => void | Promise<void>) {
  // it already ended (a failure answered by its event before the request's own answer)
  if (ended.has(op.opId)) return;
  if (onDone) pendingDone.set(op.opId, onDone);
  const id = liveId();
  if (id) opRepo.set(op.opId, id);
  let o = longOps.find((x) => x.opId === op.opId);
  if (!o) longOps.push((o = newOp(op.opId, label)));
  if (id) {
    o.repo = id;
    let set = finishing.get(id);
    if (!set) finishing.set(id, (set = new Set()));
    const s = set;
    s.add(o.done);
    void o.done.finally(() => s.delete(o.done));
  }
  publishOps();
}
/**
 * Stops what the status panel shows: the long operation (fetch, pull, push, submodule update — git is killed, the
 * repository stays as git leaves it on an interrupt), or the agent. With both running, the one on screen: the stop
 * button of a fetch used to stop the agent instead. The operations waiting behind it go on.
 */
export function stopRunning() {
  const shown = getState().operation;
  const o = longOps.find((x) => x.opId === shown?.opId) ?? longOps[0];
  if (agentOp && (!o || shown?.label === AGENT_OP_LABEL)) return void agentStop();
  if (o) return void stopOp(o.opId);
  setState({ operation: null });
}
/** stops one long operation (git is killed) or takes it out of the queue; one the engine no longer knows is dropped */
export function stopOp(opId: string) {
  return client.cancelOp(opId).catch(() => {
    forgetOp(opId)?.settle(false);
    opLog.delete(opId);
    publishOps();
  });
}

// ---------- helpers ----------

/** a path's last part, for short action names ("Stage README.md") */
const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;

export function liveInfo(id?: string | null): RepoInfo | null {
  const s = getState();
  const rid = id ?? s.activeTab;
  const info = s.repos.find((r) => r.id === rid);
  return info?.live && info.path ? info : null;
}
export function liveId(): string | null {
  return liveInfo()?.id ?? null;
}
export function isLiveActive() {
  return !!liveInfo();
}
function pathOf(id?: string | null) {
  return liveInfo(id)!.path;
}
function repoState(id?: string): RepoState | null {
  const s = getState();
  return s.repoStates[id ?? s.activeTab ?? ''] ?? null;
}

async function guard<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e: any) {
    // the whole message: the error dialog shows git's output in full
    toast(`${label} failed`, 'error', String(e?.message ?? e));
    return undefined;
  }
}

// ---------- loading ----------

function sameRefs(a: { name: string; sha: Sha }[], b: { name: string; sha: Sha }[]) {
  if (a.length !== b.length) return false;
  const m = new Map(a.map((r) => [r.name, r.sha]));
  return b.every((r) => m.get(r.name) === r.sha);
}

/** when each repository was last read from git, and which are being read now (by repository id) */
const lastRead = new Map<string, number>();
const reading = new Set<string>();
/** coming back within this long after a read reads nothing new worth the work */
const RETURN_REFRESH_MS = 2000;

export async function refresh(id?: string) {
  const info = liveInfo(id);
  if (!info) return;
  reading.add(info.id);
  lastRead.set(info.id, Date.now());
  try {
    await readRepo(info);
  } catch (e: any) {
    // the folder was deleted, moved or renamed (the engine's own check of the folder says so): the tab says so
    // with the ways out (it used to stay an empty repository, "loading…" forever, behind an error); any other
    // failure of the read is an error as before
    if (!/\bNot a git repository: /.test(String(e?.message ?? e))) throw e;
    updateRepo({ loading: false, stale: false, missing: info.path }, info.id);
  } finally {
    reading.delete(info.id);
  }
}

/** More → Refresh, ⌘R: the repository read again; a failure says what failed (it used to be an "Unexpected error") */
export async function refreshNow() {
  await guard('Refresh', () => refresh());
}

/**
 * As in Fork: back in the window (from a terminal, an IDE) or on another tab, the repository is read again, so the
 * commits, branches and changes made elsewhere show up without a refresh. Skipped while it is being read or loaded,
 * or when it was read a moment ago.
 */
export function refreshOnReturn(id = liveId()) {
  if (!id || !liveInfo(id)) return;
  const r = repoState(id);
  if (!r || r.loading || reading.has(id) || Date.now() - (lastRead.get(id) ?? 0) < RETURN_REFRESH_MS) return;
  void refresh(id).catch(() => {});
}

let watchingReturns = false;
/** the window coming back (focus, visible again, the macOS shell's `prong-activate`) and tab switches */
function watchReturns() {
  if (watchingReturns || Platform.OS !== 'web' || typeof window === 'undefined') return;
  watchingReturns = true;
  // a moment later: a tab switch that opens the repository reads it itself first
  const soon = (id?: string) => setTimeout(() => refreshOnReturn(id ?? liveId()), 50);
  window.addEventListener('focus', () => soon());
  window.addEventListener('prong-activate', () => soon());
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && soon());
  let active = getState().activeTab;
  subscribe(() => {
    const a = getState().activeTab;
    if (a === active) return;
    active = a;
    if (a) soon(a);
  });
}

// ---------- background fetch ----------

/** when each repository was last fetched (by itself as its tab opened, or by the user's fetch or pull), by id */
const lastFetched = new Map<string, number>();
/** repositories whose background fetch failed: said once, until one works again (offline, every tab would say it) */
const fetchFailed = new Set<string>();
/** a tab that comes back within this long after a fetch fetches nothing: the server seldom has news that fast */
export const AUTO_FETCH_MS = 3 * 60 * 1000;
/** the tab of a repository folder the engine names */
const repoIdOf = (dir?: string) => (dir ? getState().repos.find((r) => r.live && r.path === dir)?.id : undefined);

/**
 * As a repository's tab opens or comes back on screen, or the window comes back to the front, its remotes are
 * fetched in the background, so the remote
 * branches and the history show what the server has without pressing Fetch. Kept out of the way: at most every
 * AUTO_FETCH_MS per repository (a fetch or pull of the user's counts), not while one of its fetches, pulls or pushes
 * is under way or the agent works in it, never in the offline demo. The engine runs it light and outside the action
 * queue (staging or a commit does not wait for the network), and only when something came are the branches and the
 * history read again. Off in Preferences → General.
 */
export async function autoFetch(id = liveId()) {
  const s = getState();
  if (!id || !s.engine.online || s.serverSettings?.autoFetch === false) return;
  const info = liveInfo(id);
  const r = repoState(id);
  // not read yet (the tab asks again once it is), gone, or nothing to fetch from
  if (!info || !r || r.loading || r.missing || !r.remotes.length) return;
  if (Date.now() - (lastFetched.get(id) ?? 0) < AUTO_FETCH_MS) return;
  if (longOps.some((o) => o.repo === id) || (agentOp?.mode === 'repo' && agentOp.cwd === info.path)) return;
  lastFetched.set(id, Date.now());
  // an engine without it (one older than the interface) is no reason to say anything
  const res = await client.autoFetch(info.path, s.syncPrefs.fetchPrune).catch(() => null);
  if (!res?.opId || ended.has(res.opId)) return;
  let o = longOps.find((x) => x.opId === res.opId);
  if (!o) longOps.push((o = newOp(res.opId, `Background fetch: ${info.name}`)));
  o.background = true;
  o.repo = id;
  publishOps();
}

/**
 * A background fetch ended: nothing is said when it went well, and only what it changed is read again. A failure is
 * said once per repository, quietly, until a fetch of it works again.
 */
function backgroundDone(e: OpEvent, entry: LongOp | undefined) {
  const id = entry?.repo ?? repoIdOf(e.repo);
  entry?.settle(!e.error);
  if (e.error === 'Cancelled' || e.error === 'Stopped') return toast(`${e.label}: stopped`, 'info');
  if (e.error) {
    if (id && fetchFailed.has(id)) return;
    if (id) fetchFailed.add(id);
    return toast(`${e.label} failed`, 'info', e.error);
  }
  if (id) fetchFailed.delete(id);
  if (id && e.changed) void readRefs(id).catch(() => {});
}

/**
 * After a fetch that brought something, only what a fetch changes is read again — the branches, tags and remotes, and
 * the history as deep as the list was read — not the working tree's status, the diffs or the submodules.
 */
async function readRefs(id: string) {
  const info = liveInfo(id);
  if (!info || !repoState(id)) return;
  const snap = await client.refsSnapshot(info.path);
  const depth = repoState(id)?.commits.length ?? 0;
  const reread = depth > snap.commits.length ? await client.logPage(info.path, 0, depth).catch(() => null) : null;
  if (!repoState(id)) return;
  updateRepo((r) => {
    const files = new Map(r.commits.filter((c) => c.files).map((c) => [c.sha, c.files!]));
    const commits = (reread ?? snap.commits).map((c) => (files.has(c.sha) ? { ...c, files: files.get(c.sha) } : c));
    const logExhausted = reread ? reread.length < depth : snap.commits.length < 300;
    // the commit shown went with a branch the server deleted: HEAD instead
    const has = (list?: Commit[] | null) => !!list?.some((c) => c.sha === r.selectedCommit);
    const lost = r.selectedArea === 'commit' && !!r.selectedCommit && !has(commits) && !has(r.filteredCommits) && !has(r.historyCommits);
    const moved = lost ? { selectedCommit: snap.head, selectedFile: commits.find((c) => c.sha === snap.head)?.files?.[0]?.path ?? null } : {};
    return { commits, refs: snap.refs, remotes: snap.remotes, head: snap.head, logExhausted, ...moved };
  }, id);
  const r = repoState(id);
  if (r?.filteredCommits) void applyGraphFilter(id);
  if (r?.selectedArea === 'commit' && r.selectedCommit) void ensureCommitFiles(id, r.selectedCommit);
}

/** the repository tab on screen (none on the start screen) */
const shownTab = () => {
  const s = getState();
  return s.screen === 'repo' ? s.activeTab : null;
};

/**
 * Back in the window (from a terminal, an IDE, another app): the repository on screen fetches as its tab would on
 * opening, under the same limits (at most every AUTO_FETCH_MS, a fetch of the user's counts).
 */
export function fetchOnReturn() {
  const id = shownTab();
  if (id) void autoFetch(id);
}

let watchingTabs = false;
/**
 * A repository's tab coming on screen (opened, clicked, its workspace switched to, back from the start screen) and the
 * window coming back (focus, visible again, the macOS shell's `prong-activate`; one return often fires all three:
 * the first starts the fetch, the others find it started).
 */
function watchTabsForFetch() {
  if (watchingTabs) return;
  watchingTabs = true;
  let last = shownTab();
  subscribe(() => {
    const now = shownTab();
    if (now === last) return;
    last = now;
    // a moment later: the tab's own read goes first (a tab not read yet asks once it is, see openLive)
    if (now) setTimeout(() => void autoFetch(now), 300);
  });
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  // a moment later too: the read on return (watchReturns) goes first
  const back = () => setTimeout(fetchOnReturn, 300);
  window.addEventListener('focus', back);
  window.addEventListener('prong-activate', back);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && back());
}

/** the operation (kind and HEAD) whose prepared message already filled the commit box, by repository */
const opMessageFilled = new Map<string, string>();

/** what the submodules' own changes in a list come to, to tell whether a fresh read of them says anything new */
const insideKey = (list: { path: string; modified: number; untracked: number; files: { path: string; status: string }[] }[]) =>
  list.map((s) => `${s.path}:${s.modified}:${s.untracked}:${s.files.map((f) => f.status + f.path).join(',')}`).sort().join('|');
/** repositories read again for their submodules' changes: that read does not ask once more */
const insideFollowed = new Set<string>();
/**
 * The submodules' own changes (edited or new files) are read after the list: the engine answers the list with the
 * ones it read last when a big submodule takes long. When the fresh read says otherwise, the repository is read
 * again (once).
 */
async function followInside(info: RepoInfo) {
  const list = await client.submoduleChanges(info.path).catch(() => null);
  const r = repoState(info.id);
  if (!list || !r) return;
  // a path listed as something else (a conflict) is not joined: it says nothing new
  const other = new Set(r.unstaged.filter((f) => f.kind !== 'submodule').map((f) => f.path));
  const fresh = list.filter((s) => s.modified + s.untracked > 0 && !other.has(s.path));
  const shown = r.unstaged.filter((f) => f.inside).map((f) => ({ path: f.path, ...f.inside! }));
  if (insideKey(fresh) === insideKey(shown)) return;
  insideFollowed.add(info.id);
  void refresh(info.id).catch(() => {});
}

async function readRepo(info: RepoInfo) {
  const snap = await client.snapshot(info.path);
  // history read beyond the first page (scrolling, a branch click) stays: unchanged refs keep the list as it is,
  // changed refs re-read the same depth in one call
  const prev = repoState(info.id);
  const deep = !!prev && prev.commits.length > snap.commits.length;
  const same = deep && prev!.head === snap.head && sameRefs(prev!.refs, snap.refs);
  const reread = deep && !same ? await client.logPage(info.path, 0, prev!.commits.length).catch(() => null) : null;
  updateRepo((r) => {
    // keep lazily loaded commit files and the current selection
    const files = new Map(r.commits.filter((c) => c.files).map((c) => [c.sha, c.files!]));
    const fresh = same && r.commits.length > snap.commits.length ? r.commits : reread ?? snap.commits;
    const commits = fresh === r.commits ? fresh : fresh.map((c) => (files.has(c.sha) ? { ...c, files: files.get(c.sha) } : c));
    // more to read below? what this read says: a "no more" kept from before stopped the paging after a pull
    const logExhausted = fresh === r.commits ? r.logExhausted : reread ? reread.length < prev!.commits.length : snap.commits.length < 300;
    // the shown file keeps its diff while it is read again (below): an edit made elsewhere can keep the same
    // +/− counts ("two" → "three" on one line), so equal counts are no proof the diff is the same. The other
    // files' diffs are dropped and read again when they are selected.
    const keepDiff = (list: FileChange[], prev: FileChange[], area: Area) => list.map((f) => {
      if (r.selectedArea !== area || r.selectedFile !== f.path) return f;
      const p = prev.find((x) => x.path === f.path && x.status === f.status);
      // a large diff's notice stays too while its size does (it is not read again for it)
      const large = p?.kind === 'large' && p.additions === f.additions && p.deletions === f.deletions;
      // (with the context it was expanded to: it is read again with as much)
      return p?.hunks || p?.image || p?.conflict || large ? { ...f, hunks: p!.hunks, image: p!.image, conflict: p!.conflict, kind: p!.kind, context: p!.context, contextAll: p!.contextAll } : f;
    });
    const unstaged = keepDiff(snap.unstaged, r.unstaged, 'unstaged');
    const staged = keepDiff(snap.staged, r.staged, 'staged');
    const has = (list?: Commit[] | null) => !!list?.some((c) => c.sha === r.selectedCommit);
    const selectedCommit = r.selectedCommit && (has(commits) || has(r.filteredCommits) || has(r.historyCommits)) ? r.selectedCommit : snap.head;
    // the commit shown is gone (reset in a terminal): HEAD instead, with its first file (not the old one's file,
    // which left "Select a file" next to a list of files)
    const fallback = r.selectedArea === 'commit' && selectedCommit !== r.selectedCommit;
    const selectedFile = fallback ? commits.find((c) => c.sha === selectedCommit)?.files?.[0]?.path ?? null : r.selectedFile;
    // picked files that are gone (staged elsewhere, discarded in a terminal) leave the selection
    const pickedIn = new Set((r.selectedArea === 'unstaged' ? unstaged : r.selectedArea === 'staged' ? staged : []).map((f) => f.path));
    const kept = r.fileSelection.length ? r.fileSelection.filter((p) => pickedIn.has(p)) : r.fileSelection;
    // a merge, cherry-pick or revert stopped on conflicts: the message git prepared fills the empty commit box,
    // once (as in Fork; a cherry-pick's own message used to be lost unless typed again)
    const opKey = snap.op.kind !== 'none' && snap.op.message ? `${snap.op.kind}:${snap.head}` : '';
    const fill = !!opKey && opMessageFilled.get(info.id) !== opKey && !r.commitMessage.trim() && !r.commitDescription.trim();
    if (opKey) opMessageFilled.set(info.id, opKey);
    else opMessageFilled.delete(info.id);
    const [summary, ...rest] = fill ? snap.op.message!.split('\n') : [];
    const message = fill ? { commitMessage: summary.trim(), commitDescription: rest.join('\n').trim() } : {};
    return { commits, refs: snap.refs, remotes: snap.remotes, stashes: snap.stashes, unstaged, staged, head: snap.head, unborn: snap.unborn, missing: undefined, selectedCommit, opKind: snap.op.kind, shallow: snap.shallow, loading: false, logExhausted, selectedFile, fileSelection: kept.length > 1 ? kept : [], ...message };
  }, info.id);
  // changed files, each once: a file staged and changed again is in both lists
  const changed = new Set([...snap.unstaged, ...snap.staged].map((f) => f.path)).size;
  setState((s) => ({ repos: s.repos.map((r) => (r.id === info.id ? { ...r, currentBranch: snap.refs.find((x) => x.current)?.name ?? snap.unborn ?? '', changes: changed } : r)) }));
  const r = repoState(info.id);
  if (insideFollowed.has(info.id)) insideFollowed.delete(info.id);
  else void followInside(info);
  // the submodules' states too (moved by a checkout, a pull or by hand): the sidebar used to keep the ones read
  // when the tab opened
  if (r?.submodules?.length) void loadSubmodules(info.id);
  if (r?.filteredCommits) void applyGraphFilter(info.id);
  if (r && r.selectedFile && (r.selectedArea === 'unstaged' || r.selectedArea === 'staged')) await ensureFileDiff(info.id, r.selectedArea, r.selectedFile, false, true);
  if (r && r.selectedArea === 'commit' && r.selectedCommit) await ensureCommitFiles(info.id, r.selectedCommit);
}

export async function openLive(id: string) {
  const info = liveInfo(id);
  if (!info) return;
  // it reads the repository below: the tab switch it makes is no reason to read it once more
  lastRead.set(id, Date.now());
  const s = getState();
  const fresh = !s.repoStates[id];
  const empty = (await import('./store')).EMPTY_REPO;
  const base: RepoState = s.repoStates[id] ?? {
    ...empty,
    id,
    path: info.path,
    live: true,
    loading: true,
    // the branch filter it had at the last launch, and the sidebar's folds
    graphFilter: savedSession?.filters?.[id] ?? empty.graphFilter,
    collapsedGroups: savedSession?.folds?.[id] ? { ...empty.collapsedGroups, ...savedSession.folds[id] } : empty.collapsedGroups,
  };
  setState((st) => ({ repoStates: { ...st.repoStates, [id]: base }, tabs: st.tabs.includes(id) ? st.tabs : [...st.tabs, id], activeTab: id, screen: 'repo', repos: st.repos.map((r) => (r.id === id ? { ...r, lastOpened: Date.now() } : r)) }));
  // the engine keeps when it was opened: the start screen's "recent" order (and its "not opened yet") survive a
  // restart; it used to be kept only for repositories opened through Open or Clone
  void client.openRepo(info.path, info.workspace).catch(() => {});
  await guard('Open repository', async () => {
    // paint the last known snapshot instantly, then refresh from git
    const cachedRaw = await client.snapshotCached(info.path).catch(() => null);
    const cached = cachedRaw && Array.isArray(cachedRaw.commits) ? cachedRaw : null;
    if (cached && !s.repoStates[id]) {
      updateRepo({ commits: cached.commits, refs: cached.refs, remotes: cached.remotes, stashes: cached.stashes, unstaged: cached.unstaged, staged: cached.staged, head: cached.head, opKind: cached.op.kind, shallow: cached.shallow, selectedCommit: cached.head, selectedArea: 'commit', section: 'commits', stale: true }, id);
    }
    await refresh(id);
    if (repoState(id)?.missing) return;
    if (fresh) await reapplySavedFilter(id);
    const r = repoState(id)!;
    // the newest commit is selected unless the user picked something while it loaded (Changes, another commit):
    // that choice used to be thrown back to All Commits when the read finished
    const untouched = r.section === 'commits' && r.selectedArea === 'commit' && (!r.selectedCommit || r.selectedCommit === cached?.head);
    // (a repository with no commit yet stays where it is: its history says "No commits yet.", the status names the
    // branch its first commit makes; switching it to Changes here would undo an All Commits clicked while it loaded)
    updateRepo(untouched && r.head ? { selectedCommit: r.head, selectedArea: 'commit', section: 'commits', stale: false } : { stale: false }, id);
    if (r.head) await ensureCommitFiles(id, r.head);
    void loadSubmodules(id);
    // read: its remotes are fetched in the background (the tab may be another by now)
    if (getState().activeTab === id) void autoFetch(id);
  });
  // a read that failed (the error is shown) is not "loading" for ever
  if (repoState(id)?.loading) updateRepo({ loading: false }, id);
}

export async function openPath(path: string) {
  const ws = getState().activeWorkspace;
  const known = await guard('Open repository', () => client.openRepo(path, ws));
  if (!known) return;
  closeDialog();
  const id = `live:${known.path}`;
  setState((s) => (s.repos.some((r) => r.id === id) ? {} : { repos: [{ id, name: known.name, workspace: ws, path: known.path, currentBranch: '', changes: 0, lastOpened: Date.now(), live: true }, ...s.repos] }));
  await openLive(id);
}

export async function initPath(path: string) {
  const r = await guard('Init repository', () => client.initRepo(path));
  if (r) await openPath(r.path);
}

export async function clone(url: string, dir: string, recursive: boolean, auth?: RepoAuth | null, partial = false, name?: string) {
  const ws = getState().activeWorkspace;
  // the dialog closes once the engine has taken the clone: a refusal ("Already exists") leaves it open with what was
  // typed, to change the name or the folder (it used to close first and lose it all)
  const op = await guard('Clone', () => client.clone(url, dir, name, recursive, ws, auth, partial));
  if (!op) return;
  if (getState().dialog?.type === 'clone') closeDialog();
  track(op, `Cloning ${name ?? baseName(op.path)}`, async (ok) => {
    if (ok) await openPath(op.path);
  });
}

export async function ensureCommitFiles(id: string, sha: Sha) {
  const r = repoState(id);
  const c = r && findCommit(r, sha);
  if (!r || !c || c.files) return;
  const files = await guard('Load commit', () => client.commitFiles(pathOf(id), sha));
  if (!files) return;
  // the commit may sit in the main log, the filtered log and a file history at once
  const put = (list?: Commit[] | null) => list?.map((x) => (x.sha === sha ? { ...x, files } : x));
  updateRepo(
    (rr) => ({
      commits: put(rr.commits)!,
      filteredCommits: rr.filteredCommits ? put(rr.filteredCommits) : rr.filteredCommits,
      historyCommits: rr.historyCommits ? put(rr.historyCommits) : rr.historyCommits,
      searchResults: rr.searchResults?.commits ? { ...rr.searchResults, commits: put(rr.searchResults.commits)! } : rr.searchResults,
      selectedFile: rr.selectedCommit === sha && !rr.selectedFile ? shownFile(rr, sha, files) : rr.selectedFile,
    }),
    id,
  );
  const after = repoState(id);
  if (after?.selectedArea === 'commit' && after.selectedCommit === sha && after.selectedFile) void ensureCommitFileDiff(id, 'commit', after.selectedFile);
}

/**
 * The diff of one file of a commit or stash that came as a bare list (a commit with hundreds of files), or of a
 * large diff the user asked to load anyway (`force`).
 */
export async function ensureCommitFileDiff(id: string, area: 'commit' | 'stash', path: string, force = false) {
  const r = repoState(id);
  if (!r) return;
  const stashIndex = r.selectedStash;
  const sha = r.selectedCommit;
  const files = area === 'stash' ? r.stashes.find((s) => s.index === stashIndex)?.files : findCommit(r, sha)?.files;
  const f = files?.find((x) => x.path === path);
  const rev = area === 'stash' ? (stashIndex != null ? `stash@{${stashIndex}}` : null) : sha;
  if (!rev || !f || (!force && !f.lazy)) return;
  // media previews read both sides by themselves; only text needs the patch
  if (!force && (f.kind === 'image' || f.kind === 'audio' || f.kind === 'video')) return;
  const d = await guard('Load diff', () => client.commitFileDiff(pathOf(id), rev, path, f.oldPath, force));
  const merged: FileChange = d ? { ...d, path: f.path, oldPath: f.oldPath ?? d.oldPath, status: f.status, lazy: false } : { ...f, lazy: false };
  const swap = (list?: FileChange[]) => list?.map((x) => (x.path === path ? merged : x));
  if (area === 'stash') {
    updateRepo((rr) => ({ stashes: rr.stashes.map((s) => (s.index === stashIndex ? { ...s, files: swap(s.files)! } : s)) }), id);
    return;
  }
  const put = (list?: Commit[] | null) => list?.map((c) => (c.sha === sha ? { ...c, files: swap(c.files) } : c));
  updateRepo((rr) => ({ commits: put(rr.commits)!, filteredCommits: rr.filteredCommits ? put(rr.filteredCommits) : rr.filteredCommits, historyCommits: rr.historyCommits ? put(rr.historyCommits) : rr.historyCommits, searchResults: rr.searchResults?.commits ? { ...rr.searchResults, commits: put(rr.searchResults.commits)! } : rr.searchResults }), id);
}

export async function ensureStashFiles(id: string, index: number) {
  const r = repoState(id);
  const st = r?.stashes.find((x) => x.index === index);
  if (!r || !st || st.files.length) return;
  const files = await guard('Load stash', () => client.stashFiles(pathOf(id), index));
  if (!files) return;
  updateRepo((rr) => ({ stashes: rr.stashes.map((x) => (x.index === index ? { ...x, files } : x)), selectedFile: rr.selectedStash === index && !rr.selectedFile ? files[0]?.path ?? null : rr.selectedFile }), id);
  const after = repoState(id);
  if (after?.selectedArea === 'stash' && after.selectedStash === index && after.selectedFile) void ensureCommitFileDiff(id, 'stash', after.selectedFile);
}

const sameHunks = (a?: Hunk[], b?: Hunk[]) =>
  !!a && !!b && a.length === b.length && a.every((h, i) => h.header === b[i].header && h.lines.length === b[i].lines.length && h.lines.every((l, j) => l.kind === b[i].lines[j].kind && l.text === b[i].lines[j].text && !!l.noEol === !!b[i].lines[j].noEol));

/**
 * The diff of a Changes file, read when it is selected. `force`: a large diff the user asked to load anyway;
 * `reread`: read again although one is there (a refresh: the file may have changed on disk).
 */
export async function ensureFileDiff(id: string, area: 'unstaged' | 'staged', path: string, force = false, reread = false) {
  const r = repoState(id);
  const list = area === 'unstaged' ? r?.unstaged : r?.staged;
  const f = list?.find((x) => x.path === path);
  if (!r || !f) return;
  // a submodule's change needs its diff once: that is where its two pointers come from ("Subproject commit …")
  if (!force && !reread && (f.hunks || f.image || f.conflict || f.kind === 'binary' || (f.kind === 'submodule' && f.submodule) || (f.kind === 'large' && !r.loadedLarge[path]))) return;
  // a large diff not asked for shows its notice either way: not read again on every refresh
  if (reread && !force && f.kind === 'large' && !r.loadedLarge[path]) return;
  // "Load anyway" holds for the file until it is gone: staged, or read again, it comes in full (it used to stay on
  // "Loading the diff…" in Staged, the notice and its button gone)
  const d = await guard('Load diff', () => client.fileDiff(pathOf(id), path, area, force || !!r.loadedLarge[path], f.context));
  if (d === undefined) return;
  // git shows no diff for it (line endings only, a racy stat): read, with no lines — not "Loading…" for ever
  if (d === null) {
    if (f.kind === 'text' && !f.hunks) updateRepo((rr) => ({ [area]: (area === 'unstaged' ? rr.unstaged : rr.staged).map((x) => (x.path === path && !x.hunks ? { ...x, hunks: [] } : x)) } as any), id);
    return;
  }
  // read again and the same: the hunks stay as they are (lines picked in them, hunks folded)
  const now = (area === 'unstaged' ? repoState(id)?.unstaged : repoState(id)?.staged)?.find((x) => x.path === path);
  if (reread && now && now.kind === d.kind && !d.conflict && sameHunks(now.hunks, d.hunks)) return;
  // what the new answer does not have goes (a text that became binary keeps no hunks)
  const merged: FileChange = { ...f, hunks: undefined, image: undefined, binary: undefined, conflict: undefined, mode: undefined, truncated: undefined, ...d, status: f.status === 'U' ? 'U' : d.status, path: f.path };
  // a text diff with no hunks (an empty file, a mode change) is read too: [] tells it from "not read yet"
  if (merged.kind === 'text' && !merged.hunks) merged.hunks = [];
  if (f.status === 'U' && !merged.conflict && d.hunks) merged.conflict = conflictFromHunks(d);
  updateRepo((rr) => ({ [area]: (area === 'unstaged' ? rr.unstaged : rr.staged).map((x) => (x.path === path ? merged : x)) } as any), id);
}

// ---------- media (images, audio, video, other binaries) ----------

export interface MediaSide extends BlobSide {
  /** repository the side belongs to */
  repo: string;
  url: string;
}

/**
 * Where both sides of a change live, with URLs the engine serves them from. Commit and stash diffs pass the
 * commit / stash ref as `rev`. Throws when the repository is not backed by the engine.
 */
export async function mediaSides(area: 'unstaged' | 'staged' | 'commit' | 'stash', rev: string, file: FileChange, id = liveId()): Promise<{ before?: MediaSide; after?: MediaSide }> {
  if (!id || !engineOnline()) throw new Error('Previews need the git engine');
  const repo = pathOf(id);
  const sides = await client.mediaSides(repo, file.path, area === 'commit' || area === 'stash' ? rev : area, file.oldPath);
  const withUrl = (s?: BlobSide): MediaSide | undefined => (s ? { ...s, repo, url: client.blobUrl(repo, s.rev, s.file, s.version) } : undefined);
  return { before: withUrl(sides.before), after: withUrl(sides.after) };
}

/** Opens one side in the default app (committed versions are extracted to the engine's cache first). */
export async function openBlob(side: MediaSide) {
  await guard('Open file', async () => {
    const f = await client.blobFile(side.repo, side.rev, side.file);
    await client.systemOpen(f.path, '');
  });
}
export async function revealBlob(side: MediaSide) {
  await guard('Reveal', async () => {
    const f = await client.blobFile(side.repo, side.rev, side.file);
    await client.systemReveal(f.path);
  });
}

// ---------- Git LFS ----------

/**
 * Downloads the LFS objects of a preview's sides that are not on this machine (one at a time: the status panel shows
 * one operation). True when all of them came; the working copy is not touched.
 */
export async function downloadLfs(sides: MediaSide[]): Promise<boolean> {
  for (const s of sides.filter((x) => x.lfs && !x.lfs.local)) {
    const ok = await new Promise<boolean>((resolve) => {
      void guard('Download from Git LFS', async () => {
        track(await client.lfsDownload(s.repo, s.rev, s.file), `Downloading ${baseName(s.file)} from Git LFS`, resolve);
        return true;
      }).then((started) => started || resolve(false));
    });
    if (!ok) return false;
  }
  return true;
}

/** the working copy's Git LFS files still held as pointers (seconds on a big repository) */
export function lfsFiles(id = liveId()) {
  if (!id || !engineOnline()) return Promise.reject(new Error('Git LFS files need the git engine'));
  return client.lfsFiles(pathOf(id));
}

/** puts the real files of the pick in place of their pointers: a long operation in the repository's queue */
export async function restoreLfs(pick: LfsPick, count: number, id = liveId()) {
  if (!id) return;
  const what = pick.all ? 'all Git LFS files' : `${count} Git LFS file${count === 1 ? '' : 's'}`;
  await guard('Restore Git LFS files', async () => {
    track(await client.lfsRestore(pathOf(id), pick, count), `Restoring ${what}`, (ok) => {
      if (ok) toast(`Restored ${what}`, 'success');
    });
    return true;
  });
}

/** Pull ours/theirs/base out of conflict markers so the three-pane resolver can show them. */
function conflictFromHunks(d: FileChange) {
  const lines = (d.hunks ?? []).flatMap((h) => h.lines.filter((l) => l.kind !== 'del').map((l) => l.text));
  const ours: string[] = [];
  const theirs: string[] = [];
  const base: string[] = [];
  let mode: 'none' | 'ours' | 'base' | 'theirs' = 'none';
  for (const l of lines) {
    if (l.startsWith('<<<<<<<')) mode = 'ours';
    else if (l.startsWith('|||||||')) mode = 'base';
    else if (l.startsWith('=======')) mode = 'theirs';
    else if (l.startsWith('>>>>>>>')) mode = 'none';
    else if (mode === 'ours') ours.push(l);
    else if (mode === 'theirs') theirs.push(l);
    else if (mode === 'base') base.push(l);
  }
  return { ours, theirs, base };
}

// ---------- selection (lazy loads) ----------

/**
 * The file to show when a commit is selected: in a file history the history's file, under the name it had in that
 * commit (it used to show the commit's first file, so the history of one file showed other files' diffs); else
 * the first.
 */
function shownFile(r: RepoState, sha: Sha, files?: FileChange[]): string | null {
  if (!files?.length) return null;
  if (!r.historyPath) return files[0].path;
  // (the history's copy of the commit: the main log has it too, without the name)
  const name = r.historyCommits?.find((c) => c.sha === sha)?.fileName ?? r.historyPath;
  return (files.find((f) => f.path === name) ?? files.find((f) => f.oldPath === name) ?? files.find((f) => f.path === r.historyPath) ?? files[0]).path;
}
/** `id`: the repository it is picked in (the active one unless said: a reveal that ends after a tab switch) */
export function selectCommit(sha: Sha, id = liveId()!) {
  updateRepo((r) => {
    // in a file history its own copy of the commit (with the file's name there), else wherever it is listed
    const c = (r.historyPath ? r.historyCommits?.find((x) => x.sha === sha && x.files) : undefined) ?? findCommit(r, sha);
    // another commit picked: the blame shown over the diff goes
    return { section: 'commits', selectedCommit: sha, selectedStash: null, selectedArea: 'commit', selectedFile: shownFile(r, sha, c?.files), blame: null };
  }, id);
  void ensureCommitFiles(id, sha);
}

/**
 * How deep a branch click may read the history. The list is virtualized and the graph keeps at most a dozen
 * columns, so tens of thousands of rows stay cheap; past this the funnel (show only that branch) is the way.
 */
export const REVEAL_MAX = 60000;
/** commits read past the revealed one, so the list below it is not empty */
const REVEAL_AFTER = 200;
/**
 * A click on a branch: select its commit and scroll the history to it. When the commit is below what is loaded,
 * the engine finds its position in the (filtered) log and the missing part is read in one call.
 */
export async function revealCommit(sha: Sha) {
  const id = liveId();
  if (!id) return;
  if (repoState(id)?.historyPath) clearFileHistory();
  // a search that hides it goes: the list could not show the commit, let alone scroll to it
  const rs = repoState(id)!;
  if (rs.search.trim() && !rs.searchResults?.commits?.some((c) => c.sha === sha)) updateRepo({ search: '', searchResults: null }, id);
  const r0 = repoState(id)!;
  const filtered = !!r0.filteredCommits;
  const list = () => {
    const r = repoState(id)!;
    return r.filteredCommits ?? r.commits;
  };
  if (!list().some((c) => c.sha === sha)) {
    const revs = filtered ? filterRevs(r0.graphFilter) ?? undefined : undefined;
    updateRepo({ loadingMore: true }, id);
    const have = list().length;
    // one streamed read from what is loaded down to the commit, plus a screenful past it
    const res = await guard('Load history', () => client.logUntil(pathOf(id), sha, have, REVEAL_AFTER, revs, REVEAL_MAX));
    const at = res ? res.index : null;
    const page = res && res.index >= 0 ? res.commits : null;
    updateRepo((rr) => {
      if (!page) return { loadingMore: false };
      const short = page.length < at! - have + 1 + REVEAL_AFTER;
      if (rr.filteredCommits) return { loadingMore: false, filteredCommits: appendNew(rr.filteredCommits, page), filterExhausted: rr.filterExhausted || short };
      return { loadingMore: false, commits: appendNew(rr.commits, page), logExhausted: rr.logExhausted || short };
    }, id);
    if (at == null) return;
    if (at < 0) {
      selectCommit(sha, id);
      toast(filtered ? 'Hidden by the branch filter' : 'Too deep in the history', 'info', filtered ? 'clear the filter to see this commit' : `more than ${REVEAL_MAX.toLocaleString()} commits down; the funnel shows only this branch`);
      return;
    }
  }
  // in its own repository: the history read takes a while, and a tab switch meanwhile picked the commit (and the
  // history section) in the tab the user went to
  selectCommit(sha, id);
  if (list().some((c) => c.sha === sha)) updateRepo({ reveal: { sha, nonce: nextRevealNonce() } }, id);
}
/** `page` added after `list`, skipping commits already there */
function appendNew(list: Commit[], page: Commit[]) {
  const have = new Set(list.map((c) => c.sha));
  const add = page.filter((c) => !have.has(c.sha));
  return add.length ? [...list, ...add] : list;
}
export function selectStash(index: number) {
  const id = liveId()!;
  updateRepo((r) => {
    const st = r.stashes.find((s) => s.index === index);
    return { section: 'commits', selectedStash: index, selectedCommit: st?.sha ?? null, selectedArea: 'stash', selectedFile: st?.files[0]?.path ?? null };
  });
  void ensureStashFiles(id, index);
}
/** `keepPicked`: the ⌘/Shift selection stays (a click within it); otherwise this file alone */
export function selectFile(area: Area, path: string, keepPicked = false) {
  const id = liveId()!;
  // a file picked: its diff, not the blame shown over it
  updateRepo(keepPicked ? { selectedArea: area, selectedFile: path, blame: null } : { selectedArea: area, selectedFile: path, fileSelection: [], fileAnchor: path, blame: null });
  if (area === 'unstaged' || area === 'staged') void ensureFileDiff(id, area, path);
  else if (area === 'commit' || area === 'stash') void ensureCommitFileDiff(id, area, path);
}
export function setSection(section: Section) {
  const id = liveId()!;
  updateRepo((r) => {
    if (section === 'changes') {
      const first = r.unstaged[0] ?? r.staged[0];
      const area: Area = r.unstaged[0] ? 'unstaged' : 'staged';
      const keep = r.selectedArea === 'unstaged' || r.selectedArea === 'staged';
      return { section, selectedArea: keep ? r.selectedArea : area, selectedFile: keep ? r.selectedFile : first?.path ?? null };
    }
    const commit = findCommit(r, r.selectedCommit) ?? r.commits[0];
    return { section, selectedArea: 'commit', selectedCommit: commit?.sha ?? null, selectedStash: null, selectedFile: commit?.files?.[0]?.path ?? null };
  });
  const r = repoState(id);
  if (r?.section === 'changes' && r.selectedFile && (r.selectedArea === 'unstaged' || r.selectedArea === 'staged')) void ensureFileDiff(id, r.selectedArea, r.selectedFile);
  if (r?.section === 'commits' && r.selectedCommit) void ensureCommitFiles(id, r.selectedCommit);
}
export function loadLarge(path: string) {
  const id = liveId()!;
  updateRepo((r) => ({ loadedLarge: { ...r.loadedLarge, [path]: true } }));
  const r = repoState(id);
  if (r && (r.selectedArea === 'unstaged' || r.selectedArea === 'staged')) void ensureFileDiff(id, r.selectedArea, path, true);
  else if (r && (r.selectedArea === 'commit' || r.selectedArea === 'stash')) void ensureCommitFileDiff(id, r.selectedArea, path, true);
}
/**
 * "Expand context ±10": the shown file's diff read again with ten more unchanged lines around each change (hunks
 * that meet become one, as git makes them). Once it shows the whole file the button goes (`contextAll`).
 */
export async function expandContext(path: string) {
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r) return;
  const area = r.selectedArea;
  const force = !!r.loadedLarge[path];
  const done = (d: FileChange, before: FileChange, context: number) => ({ context, contextAll: coversWholeFile(d, context) || diffLines(d) <= diffLines(before) });
  if (area === 'unstaged' || area === 'staged') {
    const f = (area === 'unstaged' ? r.unstaged : r.staged).find((x) => x.path === path);
    if (!f) return;
    const context = (f.context ?? 3) + CONTEXT_STEP;
    const d = await guard('Load diff', () => client.fileDiff(pathOf(id), path, area, force, context));
    if (!d) return;
    const merged: FileChange = { ...f, ...d, status: f.status === 'U' ? 'U' : d.status, path: f.path, ...done(d, f, context) };
    updateRepo((rr) => ({ [area]: (area === 'unstaged' ? rr.unstaged : rr.staged).map((x) => (x.path === path ? merged : x)) } as any), id);
    return;
  }
  const stashIndex = r.selectedStash;
  const sha = r.selectedCommit;
  const files = area === 'stash' ? r.stashes.find((s) => s.index === stashIndex)?.files : findCommit(r, sha)?.files;
  const f = files?.find((x) => x.path === path);
  const rev = area === 'stash' ? (stashIndex != null ? `stash@{${stashIndex}}` : null) : sha;
  if (!f || !rev) return;
  const context = (f.context ?? 3) + CONTEXT_STEP;
  const d = await guard('Load diff', () => client.commitFileDiff(pathOf(id), rev, path, f.oldPath, force, context));
  if (!d) return;
  const merged: FileChange = { ...d, path: f.path, oldPath: f.oldPath ?? d.oldPath, status: f.status, lazy: false, ...done(d, f, context) };
  const swap = (list?: FileChange[]) => list?.map((x) => (x.path === path ? merged : x));
  if (area === 'stash') return void updateRepo((rr) => ({ stashes: rr.stashes.map((s) => (s.index === stashIndex ? { ...s, files: swap(s.files)! } : s)) }), id);
  const put = (list?: Commit[] | null) => list?.map((c) => (c.sha === sha ? { ...c, files: swap(c.files) } : c));
  updateRepo((rr) => ({ commits: put(rr.commits)!, filteredCommits: rr.filteredCommits ? put(rr.filteredCommits) : rr.filteredCommits, historyCommits: rr.historyCommits ? put(rr.historyCommits) : rr.historyCommits, searchResults: rr.searchResults?.commits ? { ...rr.searchResults, commits: put(rr.searchResults.commits)! } : rr.searchResults }), id);
}

// ---------- staging ----------

/**
 * A git operation on the active repository, then a refresh. `after` (usually the success message) runs only when
 * the operation succeeded: a failed checkout used to show its error and then "Checked out …" in green.
 */
interface MutateOptions {
  /** a way out offered with the error (e.g. "Stash, switch and reapply") */
  failAction?: (message: string) => ErrorAction | undefined;
  /**
   * How it is undone: 'index' — staging, the index goes back to its state before; or from the result and HEAD
   * before / after, the entry (null: nothing to undo, e.g. a merge that stopped on conflicts)
   */
  undo?: 'index' | ((c: { result: any; before: HeadState; after: HeadState }) => Omit<UndoEntry, 'id' | 'at' | 'head'> | null);
  /** HEAD may move: the submodules whose recorded commit changed follow it (Preferences) */
  moves?: boolean;
}
interface HeadState {
  head: Sha;
  /** the current branch; null when detached */
  branch: string | null;
}
function headState(id: string): HeadState {
  const r = repoState(id);
  return { head: r?.head ?? '', branch: r?.refs.find((x) => x.kind === 'branch' && x.current)?.name ?? null };
}

/** actions of each repository still finishing (their refresh and Undo entry come last): Undo waits for them */
const finishing = new Map<string, Set<Promise<boolean>>>();
async function mutate(label: string, fn: (path: string) => Promise<unknown>, after?: () => void, opts: MutateOptions = {}): Promise<boolean> {
  const id = liveId();
  if (!id) return false;
  const run = mutateIn(id, label, fn, after, opts);
  let set = finishing.get(id);
  if (!set) finishing.set(id, (set = new Set()));
  set.add(run);
  try {
    return await run;
  } finally {
    set.delete(run);
  }
}
async function mutateIn(id: string, label: string, fn: (path: string) => Promise<unknown>, after: (() => void) | undefined, opts: MutateOptions): Promise<boolean> {
  const p = pathOf(id);
  const before = headState(id);
  const tree = opts.undo === 'index' ? await client.writeTree(p).catch(() => null) : null;
  let ok = true;
  let result: unknown;
  try {
    result = await fn(p);
  } catch (e: any) {
    ok = false;
    const message = String(e?.message ?? e);
    // taken out of the queue by the user
    if (message === 'Cancelled') toast(`${label}: cancelled`, 'info');
    // stopped while it ran (the queue's Stop)
    else if (message === 'Stopped' || /\bStopped$/.test(message)) toast(`${label}: stopped`, 'info', 'git was stopped where it was.');
    else toast(`${label} failed`, 'error', message, opts.failAction?.(message));
  }
  await guard('Refresh', () => refresh(id));
  if (!ok) return false;
  after?.();
  // the shown file may have followed to the other list (staged, unstaged): its diff there is read too (it stayed
  // empty — "No textual changes." — until clicked again)
  const shown = repoState(id);
  if (shown?.selectedFile && (shown.selectedArea === 'unstaged' || shown.selectedArea === 'staged')) void ensureFileDiff(id, shown.selectedArea, shown.selectedFile);
  const now = headState(id);
  if (opts.undo === 'index') {
    if (tree) pushUndo(id, { label, head: now.head, run: (q) => client.readTree(q, tree) });
  } else if (opts.undo) {
    const u = opts.undo({ result, before, after: now });
    if (u) pushUndo(id, { ...u, head: now.head });
  }
  if (opts.moves) void followSubmodules(id, before.head, now.head);
  return true;
}

// ---------- undo ----------

const UNDO_MAX = 30;
let undoSeq = 0;
function pushUndo(id: string, e: Omit<UndoEntry, 'id' | 'at'>) {
  setState((s) => ({ undo: { ...s.undo, [id]: [...(s.undo[id] ?? []), { ...e, id: ++undoSeq, at: Date.now() }].slice(-UNDO_MAX) } }));
}
function dropUndo(id: string, all = false) {
  setState((s) => ({ undo: { ...s.undo, [id]: all ? [] : (s.undo[id] ?? []).slice(0, -1) } }));
}
/** the branch went back where it was (merge, pull, rebase, cherry-pick, revert): `reset --keep` keeps local changes */
const moveBack = (label: string) => (c: { before: HeadState; after: HeadState }) =>
  c.before.head && c.after.head !== c.before.head && c.after.branch === c.before.branch && (repoState()?.opKind ?? 'none') === 'none'
    ? { label, moves: true, run: (q: string) => client.reset(q, c.before.head, 'keep') }
    : null;
/** back to the branch (or detached commit) it was on */
const switchBack = (label: string, dropBranch?: string) => (c: { before: HeadState; after: HeadState }) =>
  c.before.branch === c.after.branch && c.before.head === c.after.head
    ? null
    : {
        label,
        moves: true,
        run: async (q: string) => {
          if (c.before.branch) await client.checkout(q, c.before.branch);
          else await client.checkoutDetached(q, c.before.head);
          // a branch made by this checkout goes too: it still points where it was made (HEAD never moved)
          if (dropBranch) await client.deleteRefAt(q, `refs/heads/${dropBranch}`, c.after.head);
        },
      };

/**
 * Takes back the newest action of the repository (the toolbar's Undo, ⌘Z), when HEAD is still where that action
 * left it. Undo itself is not recorded.
 */
export async function undoLast(id = liveId()) {
  if (!id) return;
  // the agent runs git in this repository by itself: nothing of it goes through the queue
  if (agentOp?.mode === 'repo' && agentOp.cwd === liveInfo(id)?.path) return toast('Wait for the agent to finish', 'info');
  // ⌘Z right after an action undoes that action: it waits for the action to finish (its Undo entry comes last),
  // instead of undoing the one before; a fetch or pull under way is waited for the same way (Undo takes its turn)
  const waits = longOps.filter((o) => o.repo === id && !o.background).map((o) => o.label);
  if (waits.length) toast('Undo waits its turn', 'info', `It runs after ${waits.join(', ')}`);
  const pending = [...(finishing.get(id) ?? [])];
  if (pending.length) await Promise.allSettled(pending);
  const entry = getState().undo[id]?.at(-1);
  if (!entry) return toast('Nothing to undo', 'info');
  const r = repoState(id);
  if (r && r.head !== entry.head) {
    // something moved HEAD since (a command in a terminal, an action Prong cannot undo): every older entry is stale too
    dropUndo(id, true);
    return toast(`Cannot undo “${entry.label}”`, 'info', 'The repository changed since then (another commit, checkout or a command in a terminal).');
  }
  const go = () => {
    dropUndo(id);
    void mutate(`Undo ${entry.label}`, entry.run, () => toast(`Undone: ${entry.label}`, 'success'), { moves: entry.moves });
  };
  const warn = entry.warn?.();
  if (warn) confirm(`Undo ${entry.label}?`, warn, go, 'Undo', true);
  else go();
}

/**
 * After HEAD moved (checkout, pull, merge, reset, an undo…): the submodules whose recorded commit changed follow
 * it — only those checked out and still at the commit recorded before, so a submodule the user moved or never
 * initialized is left alone. Off in Preferences → General.
 */
async function followSubmodules(id: string, from: Sha, to: Sha) {
  if (!from || !to || from === to || getState().serverSettings?.autoUpdateSubmodules === false) return;
  const info = liveInfo(id);
  if (!info) return;
  const list = await client.changedSubmodules(info.path, from, to).catch(() => []);
  const follow = list.filter((s) => s.inSync);
  const moved = list.filter((s) => s.initialized && !s.inSync);
  if (moved.length) toast(`${moved.length} submodule${moved.length === 1 ? '' : 's'} left where you put ${moved.length === 1 ? 'it' : 'them'}`, 'info', `${moved.map((s) => s.path).join(', ')}: checked out at another commit than the one recorded before, so not moved`);
  if (!follow.length) return;
  await guard('Update submodules', async () => track(await client.submoduleUpdate(info.path, follow.map((s) => s.path), true), `Updating ${follow.length} submodule${follow.length === 1 ? '' : 's'}: ${follow.map((s) => s.path).join(', ')}`));
}

/**
 * Amend ticked with an empty box before the history was read: the box got nothing to amend with (it stayed empty).
 * The last commit's message is read by itself and fills the box, if it is still empty and Amend still on.
 */
export async function fillAmendMessage() {
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r?.amend || r.commitMessage.trim() || r.commitDescription.trim() || r.commits.some((c) => c.sha === r.head)) return;
  const [c] = (await client.logPage(pathOf(id), 0, 1, ['HEAD']).catch(() => null)) ?? [];
  if (!c) return;
  updateRepo((rr) => (rr.amend && !rr.commitMessage.trim() && !rr.commitDescription.trim() ? { commitMessage: c.subject, commitDescription: c.body ?? '' } : {}), id);
}
/** a submodule listed for the changes in its own files alone (its commit is the recorded one) */
const insideOnly = (path: string) => !!repoState()?.unstaged.some((f) => f.path === path && f.inside?.only);
/** said when only such submodules were asked to be staged */
function insideOnlyNote(verb: 'stage', paths: string[]) {
  const what = paths.length === 1 ? paths[0] : `${paths.length} submodules`;
  toast(`Nothing to ${verb} in ${what}`, 'info', `${paths.length === 1 ? 'Its' : 'Their'} commit is the one recorded here; the changes are in ${paths.length === 1 ? 'its' : 'their'} own files. Open the submodule (→ on its row) and commit them there: then the new commit shows here, to stage.`);
}
export function stageFile(path: string) {
  if (insideOnly(path)) return insideOnlyNote('stage', [path]);
  void mutate(`Stage ${baseName(path)}`, (p) => client.stage(p, [path]), () => {
    const r = repoState();
    if (r?.selectedFile === path) updateRepo({ selectedArea: r.staged.some((f) => f.path === path) ? 'staged' : 'unstaged' });
  }, { undo: 'index' });
}
export function unstageFile(path: string) {
  void mutate(`Unstage ${baseName(path)}`, (p) => client.unstage(p, [path]), () => {
    const r = repoState();
    if (r?.selectedFile === path) updateRepo({ selectedArea: r.unstaged.some((f) => f.path === path) ? 'unstaged' : 'staged' });
  }, { undo: 'index' });
}
export function stageAll() {
  // conflicted files stay out: `git add -A` would mark them resolved with their conflict markers still inside (the
  // mock always left them); each is resolved in its view (a side, Both, Mark resolved)
  const r0 = repoState();
  const conflicted = r0?.unstaged.filter((f) => f.status === 'U').map((f) => f.path) ?? [];
  const rest = conflicted.length ? r0!.unstaged.filter((f) => f.status !== 'U' && !f.inside?.only).map((f) => f.path) : [];
  // submodules listed for their own files alone: `git add -A` leaves them as they are
  const onlyInside = r0?.unstaged.filter((f) => f.inside?.only).map((f) => f.path) ?? [];
  if (!conflicted.length && onlyInside.length && onlyInside.length === r0!.unstaged.length) return insideOnlyNote('stage', onlyInside);
  if (conflicted.length && !rest.length) return toast('Only conflicted files are left', 'info', 'Resolve each one in its view: Use ours / Use theirs / Both, or edit it and Mark resolved');
  void mutate(
    'Stage all',
    (p) => (conflicted.length ? client.stage(p, rest) : client.stageAll(p)),
    () => {
      updateRepo((r) => ({ selectedArea: 'staged', selectedFile: r.staged.some((f) => f.path === r.selectedFile) ? r.selectedFile : r.staged[0]?.path ?? null }));
      if (conflicted.length) toast(`Staged all but ${conflicted.length} conflicted file${conflicted.length === 1 ? '' : 's'}`, 'info', 'Resolve each one in its view: Use ours / Use theirs / Both, or edit it and Mark resolved');
    },
    { undo: 'index' },
  );
}
export function unstageAll() {
  void mutate('Unstage all', (p) => client.unstageAll(p), () => updateRepo((r) => ({ selectedArea: 'unstaged', selectedFile: r.unstaged.some((f) => f.path === r.selectedFile) ? r.selectedFile : r.unstaged[0]?.path ?? null })), { undo: 'index' });
}
/** a discard is undone from the copies the engine kept (none for a very large one: then it says so) */
const fromCopies = (label: string) => (c: { result: { undo: string | null; tooLarge?: boolean } }) => {
  if (!c.result?.undo) {
    // nothing was lost (a nested repository left alone): no Undo, and nothing to say
    if (c.result?.tooLarge !== false) toast(`${label}: too large to keep a copy`, 'info', 'This discard cannot be undone.');
    return null;
  }
  const token = c.result.undo;
  return { label, run: (q: string) => client.undoDiscard(q, token) };
};
/** a name for an action on files: "Stage README.md", "Stage 3 files" */
/** a name for an action on files: "Stage README.md", "Stage 3 files", "Stage src/ui/" (`what`: a folder) */
const filesLabel = (verb: string, paths: string[], what?: string) => (what ? `${verb} ${what}` : paths.length === 1 ? `${verb} ${baseName(paths[0])}` : `${verb} ${paths.length} files`);
/** after staging or unstaging a group: the selection is gone, the shown file is followed to where it went */
const followFiles = () =>
  updateRepo((r) => {
    const sel = r.selectedFile;
    const area: Area = sel && r.staged.some((f) => f.path === sel) && r.selectedArea === 'unstaged' ? 'staged' : sel && r.unstaged.some((f) => f.path === sel) && r.selectedArea === 'staged' ? 'unstaged' : r.selectedArea;
    return { fileSelection: [], selectedArea: area };
  });
/**
 * several Changes files at once (the ⌘/Shift selection, a folder's files); Undo puts the index back as it was.
 * `what`: the folder they are, for the action's name
 */
export function stageFiles(all: string[], what?: string) {
  const paths = all.filter((p) => !insideOnly(p));
  if (all.length && !paths.length) return insideOnlyNote('stage', all);
  if (paths.length) void mutate(filesLabel('Stage', paths, what), (p) => client.stage(p, paths), followFiles, { undo: 'index' });
}
export function unstageFiles(paths: string[], what?: string) {
  if (paths.length) void mutate(filesLabel('Unstage', paths, what), (p) => client.unstage(p, paths), followFiles, { undo: 'index' });
}
/**
 * What discarding a submodule does, said in its block of the Discard dialog: one whose commit is not the one recorded
 * here goes back to it (its own changes stay, or git refuses when they are in the way); one at the recorded commit has
 * its own changes dropped (the dialog lists them). Null for a path that is not a submodule.
 */
export function submoduleDiscardText(path: string): string | null {
  const f = repoState()?.unstaged.find((x) => x.path === path && x.kind === 'submodule');
  if (!f) return null;
  const short = (sha?: string) => (sha ? sha.slice(0, 7) : '?');
  const inside = f.inside && f.inside.modified + f.inside.untracked > 0 ? f.inside : null;
  const what = inside ? [inside.modified ? `${inside.modified} changed` : '', inside.untracked ? `${inside.untracked} new` : ''].filter(Boolean).join(', ') : '';
  if (!f.inside?.only && f.submodule && f.submodule.before !== f.submodule.after)
    return `${path} goes back to ${short(f.submodule.before)}, the commit recorded here (it is at ${short(f.submodule.after)})${inside ? `; its own changes (${what}) stay, or git refuses when they are in the way` : ''}.`;
  if (!inside) return null;
  return `${path} is at the commit recorded here: the changes in its own files are dropped (${what}).`;
}
export function discardFiles(all: string[], what?: string) {
  const paths = all;
  if (!paths.length) return;
  if (paths.length === 1) return discardFile(paths[0]);
  const label = filesLabel('Discard', paths, what);
  openDialog({
    type: 'discard',
    title: what ? `Discard the changes in ${what}?` : `Discard ${paths.length} files?`,
    note: `${what ? `${paths.length} files: their` : 'Their'} changes are dropped. Prong keeps a copy: Undo in the toolbar (${UNDO_KEY}) brings them back.`,
    confirmLabel: 'Discard',
    paths,
    what,
    onConfirm: ({ staged }) => discarding(label, paths, { staged }, () => updateRepo({ fileSelection: [] })),
  });
}
/**
 * The discard itself; a repository of its own among the paths (git lists one as "dir/") is left alone by the engine
 * — its history cannot be copied for Undo — and the user is told (it used to be deleted, .git and all).
 * `staged`: the submodules among the paths lose what is staged inside them too (the dialog's tick).
 */
function discarding(label: string, paths: string[], opts: { staged?: boolean } = {}, after?: () => void) {
  let kept: string[] = [];
  void mutate(
    label,
    async (p) => {
      const r = await client.discard(p, paths, opts);
      kept = r.kept ?? [];
      return r;
    },
    () => {
      after?.();
      if (kept.length) toast(`Left ${kept.join(', ')} alone`, 'info', `${kept.length === 1 ? 'It is a repository' : 'They are repositories'} of ${kept.length === 1 ? 'its' : 'their'} own, with ${kept.length === 1 ? 'its' : 'their'} own history: delete in ${PHRASES.fileManager} if you mean to, or add to .gitignore.`);
    },
    { undo: fromCopies(label) },
  );
}
/** several .gitignore lines in one action (one refresh, one message), not one action per file */
export function ignoreFiles(patterns: string[]) {
  if (!patterns.length) return;
  if (patterns.length === 1) return addToGitignore(patterns[0]);
  void mutate('Add to .gitignore', (p) => client.appendIgnore(p, patterns.join('\n')), () => toast(`Added ${patterns.length} lines to .gitignore`, 'success'));
}
export function discardFile(path: string) {
  const sub = submoduleDiscardText(path);
  const label = `Discard ${baseName(path)}`;
  if (sub) {
    const moves = !insideOnly(path);
    return openDialog({
      type: 'discard',
      title: moves ? `Move ${path} back?` : `Discard the changes inside ${path}?`,
      note: `Prong keeps ${moves ? 'where it was' : 'a copy'}: Undo in the toolbar (${UNDO_KEY}) brings ${moves ? 'it' : 'them'} back.`,
      confirmLabel: moves ? 'Move back' : 'Discard',
      paths: [path],
      onConfirm: ({ staged }) => discarding(label, [path], { staged }),
    });
  }
  openDialog({
    type: 'discard',
    title: 'Discard changes?',
    note: `All changes in ${path} are dropped. Prong keeps a copy: Undo in the toolbar (${UNDO_KEY}) brings them back.`,
    confirmLabel: 'Discard',
    paths: [path],
    onConfirm: () => discarding(label, [path]),
  });
}
/**
 * Every unstaged change, the submodules' included: each goes as if discarded from its own row (back to the recorded
 * commit, or its own changes dropped). With submodules among the changes it asks in the Discard dialog — their blocks
 * and the tick for what is staged inside them, as a row's discard does; otherwise a plain confirmation.
 */
export function discardAll() {
  const r = repoState();
  const run = (staged: boolean) => void mutate('Discard all', (p) => client.discardAll(p, { staged }), undefined, { undo: fromCopies('Discard all') });
  const note = `All unstaged changes and untracked files are dropped, the submodules' too. Prong keeps a copy: Undo in the toolbar (${UNDO_KEY}) brings them back.`;
  if (r?.unstaged.some((f) => f.kind === 'submodule'))
    return openDialog({ type: 'discard', title: 'Discard all changes?', note, confirmLabel: 'Discard all', paths: r.unstaged.map((f) => f.path), onConfirm: ({ staged }) => run(staged) });
  confirm('Discard all changes?', `All unstaged changes and untracked files are dropped. Prong keeps a copy: Undo in the toolbar (${UNDO_KEY}) brings them back.`, () => run(true), 'Discard all', true);
}
function fileAndHunk(area: 'unstaged' | 'staged', path: string, hunkId: string) {
  const r = repoState();
  const f = (area === 'unstaged' ? r?.unstaged : r?.staged)?.find((x) => x.path === path);
  const h = f?.hunks?.find((x) => x.id === hunkId);
  return f && h ? { f, h } : null;
}
export function stageHunk(path: string, hunkId: string) {
  const fh = fileAndHunk('unstaged', path, hunkId);
  if (fh) void mutate(`Stage hunk of ${baseName(path)}`, (p) => client.stageHunk(p, fh.f, fh.h), undefined, { undo: 'index' });
}
export function unstageHunk(path: string, hunkId: string) {
  const fh = fileAndHunk('staged', path, hunkId);
  if (fh) void mutate(`Unstage hunk of ${baseName(path)}`, (p) => client.unstageHunk(p, fh.f, fh.h), undefined, { undo: 'index' });
}
export function discardHunk(path: string, hunkId: string) {
  const fh = fileAndHunk('unstaged', path, hunkId);
  if (fh) confirm('Discard hunk?', 'The selected hunk is reverted in the working copy (Undo brings it back).', () => void mutate(`Discard hunk of ${baseName(path)}`, (p) => client.discardHunk(p, fh.f, fh.h), undefined, { undo: fromCopies(`Discard hunk of ${baseName(path)}`) }), 'Discard', true);
}
export function stageLines(path: string, hunkId: string, lines: number[]) {
  const fh = fileAndHunk('unstaged', path, hunkId);
  const part = fh && partialHunk(fh.h, lines, 'forward');
  if (fh && part) void mutate(`Stage ${lines.length} line${lines.length > 1 ? 's' : ''}`, (p) => client.stageHunk(p, fh.f, part), undefined, { undo: 'index' });
}
export function unstageLines(path: string, hunkId: string, lines: number[]) {
  const fh = fileAndHunk('staged', path, hunkId);
  const part = fh && partialHunk(fh.h, lines, 'reverse');
  if (fh && part) void mutate(`Unstage ${lines.length} line${lines.length > 1 ? 's' : ''}`, (p) => client.unstageHunk(p, fh.f, part), undefined, { undo: 'index' });
}
export function discardLines(path: string, hunkId: string, lines: number[]) {
  const fh = fileAndHunk('unstaged', path, hunkId);
  const part = fh && partialHunk(fh.h, lines, 'reverse');
  if (fh && part)
    confirm(`Discard ${lines.length} line${lines.length > 1 ? 's' : ''}?`, 'The picked lines are reverted in the working copy (Undo brings them back).', () => void mutate('Discard lines', (p) => client.discardHunk(p, fh.f, part), undefined, { undo: fromCopies(`Discard ${lines.length} line${lines.length > 1 ? 's' : ''}`) }), 'Discard', true);
}
/** a conflicted file resolved to one side (or both, ours first) and marked resolved */
export function resolveConflict(path: string, take: 'ours' | 'theirs' | 'both') {
  void mutate(`Resolve ${baseName(path)} (${take})`, (p) => client.resolveConflict(p, path, take), () => toast(`Resolved ${baseName(path)}: ${take === 'both' ? 'both sides' : take}`, 'success'));
}
/** a conflicted file resolved conflict by conflict as picked in its view, and marked resolved */
export function resolveConflictParts(path: string, choices: ConflictChoice[]) {
  void mutate(`Resolve ${baseName(path)}`, (p) => client.resolveConflictParts(p, path, choices), () => toast(`Resolved ${baseName(path)}: ${choices.length} conflict${choices.length === 1 ? '' : 's'} as picked`, 'success'));
}
/** a conflicted file the user edited by hand: staged, which tells git it is resolved */
export function markResolved(path: string) {
  void mutate(`Mark ${baseName(path)} resolved`, (p) => client.stage(p, [path]), () => toast(`${baseName(path)} marked resolved`, 'success'));
}

// ---------- commits & remote ----------

export function commit(andPush = false) {
  const r = repoState();
  if (!r) return;
  // ⌘⏎ with nothing to commit: a hint in the status line, not the error window (nothing failed)
  if (!r.commitMessage.trim()) return toast('Commit message is empty', 'info', 'Write a summary first');
  if (r.staged.length === 0 && !r.amend && r.opKind !== 'merge') return toast('Nothing staged', 'info', 'Stage files first (Space, or + on a file)');
  const message = r.commitDescription.trim() ? `${r.commitMessage.trim()}\n\n${r.commitDescription.trim()}` : r.commitMessage.trim();
  const subject = r.commitMessage.trim();
  void mutate(r.amend ? 'Amend' : 'Commit', (p) => client.commit(p, message, r.amend), () => {
    updateRepo({ commitMessage: '', commitDescription: '', amend: false });
    toast(r.amend ? 'Amended last commit' : 'Committed', 'success');
    if (andPush) push({});
  }, {
    // the commit goes, its changes stay staged (an amend: the commit as it was before)
    undo: (c) =>
      c.before.head
        ? {
            label: `${r.amend ? 'Amend' : 'Commit'} “${subject.length > 48 ? subject.slice(0, 47) + '…' : subject}”`,
            run: (q) => client.reset(q, c.before.head, 'soft'),
            warn: () => {
              const now = repoState();
              const cur = now?.refs.find((x) => x.kind === 'branch' && x.current);
              const up = cur?.upstream ? now?.refs.find((x) => x.name === cur.upstream) : undefined;
              return up && up.sha === c.after.head ? `It is already on ${up.name}: undoing it here leaves it there, and the next push needs force.` : undefined;
            },
          }
        : null,
  });
}
/** Fetch: one remote or all, pruning and all tags as the dialog last had them unless given */
export function fetch(opts: FetchOptions = {}) {
  closeDialog();
  const id = liveId();
  if (!id) return;
  const prefs = getState().syncPrefs;
  const prune = opts.prune ?? prefs.fetchPrune;
  const tags = opts.tags ?? prefs.fetchTags;
  lastFetched.set(id, Date.now());
  void guard('Fetch', async () => track(await client.fetch(pathOf(id), opts.remote, prune, tags), opts.remote ? `Fetching ${opts.remote}` : 'Fetching all remotes'));
}
/** the remote a branch's upstream lives on (remote names may hold a slash, so by prefix) */
export function upstreamRemote(r: { remotes: { name: string }[] }, upstream?: string) {
  if (!upstream) return undefined;
  return r.remotes.filter((x) => upstream.startsWith(x.name + '/')).sort((a, b) => b.name.length - a.name.length)[0]?.name;
}
/**
 * Completes a shallow clone: the history that `clone --depth` left out is fetched (`fetch --unshallow`), so blame,
 * file history and rebases onto old commits work again. `allBranches` also widens a single-branch clone, which is
 * what `--depth` leaves behind, so every branch of the remote comes along.
 */
export function unshallow(opts: { remote?: string; allBranches?: boolean } = {}) {
  closeDialog();
  const id = liveId();
  if (!id) return;
  const r = repoState(id);
  if (r && r.shallow === false) return toast('The history is already complete', 'info');
  void guard('Fetch full history', async () => track(await client.unshallow(pathOf(id), opts), 'Fetching the full history'));
}
/**
 * Widens a narrow clone: the remote follows every branch (`remote set-branches '*'`) and is fetched, so the branches a
 * `--single-branch` clone never asked for finally show up. Plain fetching cannot do it — git only asks for its list.
 */
export function followAllBranches(remote?: string) {
  closeDialog();
  const id = liveId();
  if (!id) return;
  const r = repoState(id);
  const rm = remote ?? r?.remotes.find((x) => x.narrow)?.name ?? r?.remotes[0]?.name;
  if (r && rm && r.remotes.some((x) => x.name === rm && !x.narrow)) return toast(`${rm} already follows every branch`, 'info');
  void guard('Fetch every branch', async () => track(await client.followAllBranches(pathOf(id), rm), `Fetching every branch${rm ? ` of ${rm}` : ''}`));
}
/**
 * Pull into the current branch: its upstream, or the branch of the remote the dialog picked; merge, rebase or
 * fast-forward only (the Preferences' pull mode unless given); local changes stashed around it when asked.
 * It fetches the remote as it goes — the branch list and the commits of its other branches come up to date with the
 * pull, pruning what the server dropped (the Fetch dialog's setting), so no separate fetch is needed afterwards.
 */
export function pull(opts: PullOptions | 'merge' | 'rebase' | 'ff' = {}) {
  closeDialog();
  const o: PullOptions = typeof opts === 'string' ? { strategy: opts } : opts;
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r) return;
  const cur = r.refs.find((x) => x.kind === 'branch' && x.current);
  if (!cur) return toast('Nothing to pull into', 'info', 'HEAD is detached: check out a branch first.');
  const s = getState();
  const strategy = o.strategy ?? s.serverSettings?.pullMode ?? 'merge';
  const autostash = o.autostash ?? s.syncPrefs.pullAutostash;
  const from = o.remote && o.branch ? `${o.remote}/${o.branch}` : cur.upstream;
  if (!from) return toast(`${cur.name} tracks no remote branch`, 'info', 'Pick the branch to pull in the Pull dialog, or set an upstream.');
  const before = headState(id);
  // it fetches the remote as it goes: a tab opening right after has nothing to fetch
  lastFetched.set(id, Date.now());
  void guard('Pull', async () =>
    track(await client.pull(pathOf(id), strategy, { remote: o.remote, branch: o.remote ? o.branch : undefined, autostash, prune: o.prune ?? s.syncPrefs.fetchPrune }), `Pulling ${from} into ${cur.name} (${strategy === 'ff' ? 'fast-forward' : strategy})`, async (ok) => {
      if (!ok) return;
      const after = headState(id);
      const u = moveBack(`Pull ${from}`)({ before, after });
      if (u) pushUndo(id, { ...u, head: after.head });
      void followSubmodules(id, before.head, after.head);
    }),
  );
}
/**
 * Push a local branch (the current one unless given) to a branch of a remote: by default the one it tracks, else
 * the same name on the first remote, which it then tracks.
 */
export function push(opts: PushOptions = {}) {
  closeDialog();
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r) return;
  const local = r.refs.find((x) => x.kind === 'branch' && (opts.branch ? x.name === opts.branch : x.current));
  if (!local) return toast('Nothing to push', 'info', opts.branch ? `There is no local branch ${opts.branch}.` : 'HEAD is detached: check out a branch first.');
  const upRemote = upstreamRemote(r, local.upstream);
  const remote = opts.remote ?? upRemote ?? r.remotes[0]?.name;
  if (!remote) return toast('No remote to push to', 'info', 'Add one under Remotes in the sidebar.');
  const remoteBranch = opts.remoteBranch ?? (local.upstream && upRemote === remote ? local.upstream.slice(remote.length + 1) : local.name);
  const tracks = local.upstream === `${remote}/${remoteBranch}`;
  const setUpstream = opts.setUpstream ?? !local.upstream;
  void guard('Push', async () =>
    track(await client.push(pathOf(id), { remote, branch: local.name, remoteBranch, force: !!opts.force, tags: !!opts.tags, setUpstream: setUpstream && !tracks }), `Pushing ${local.name} to ${remote}/${remoteBranch}${opts.force ? ' (force)' : ''}`),
  );
}

/**
 * Pull from a branch's row: the current branch as the toolbar's Pull does it (or its dialog, when it tracks nothing);
 * another one is fast-forwarded to the branch it tracks without checking it out (refused when they went both ways).
 */
export function pullBranch(name: string) {
  const id = liveId();
  const r = repoState(id ?? undefined);
  const b = r?.refs.find((x) => x.kind === 'branch' && x.name === name);
  if (!id || !b) return;
  if (b.current) return b.upstream ? pull() : openDialog({ type: 'pull' });
  if (!b.upstream) return toast(`${name} tracks no remote branch`, 'info', 'Set its upstream from the branch menu, or push it once.');
  void guard('Pull', async () => track(await client.pullBranch(pathOf(id), name), `Pulling ${b.upstream} into ${name}`));
}
/**
 * Sync from a branch's row. The current branch: local changes stashed, the upstream pulled (the Preferences' pull
 * mode), the branch pushed, the changes put back. Another branch: fast-forwarded when behind, pushed when ahead.
 */
export function syncBranch(name: string) {
  const id = liveId();
  const r = repoState(id ?? undefined);
  const b = r?.refs.find((x) => x.kind === 'branch' && x.name === name);
  if (!id || !b) return;
  if (!b.upstream) return toast(`${name} tracks no remote branch`, 'info', 'Push it once to publish it, then sync.');
  const strategy = getState().serverSettings?.pullMode ?? 'merge';
  const before = headState(id);
  void guard('Sync', async () =>
    track(await client.syncBranch(pathOf(id), name, strategy), `Syncing ${name} with ${b.upstream}`, async (ok) => {
      if (ok && b.current) void followSubmodules(id, before.head, headState(id).head);
    }),
  );
}

// ---------- branches / tags / integration ----------

/** git refusing to switch because local changes (tracked or untracked) would be overwritten */
const CHANGES_IN_THE_WAY = /would be overwritten by checkout|Please commit your changes or stash them|untracked working tree files would be (overwritten|removed)/i;

/**
 * Switching to a branch, as Fork does it (also a double click in the sidebar or the history). A remote branch means
 * its local branch: the one that tracks it, else the same-named one, else a new one that tracks it. When git refuses
 * because local changes are in the way, the error offers to stash them, switch, and put them back.
 */
export function checkout(name: string) {
  const r = repoState();
  const ref = r?.refs.find((x) => x.name === name);
  let target = !ref && name.startsWith('origin/') ? name.slice('origin/'.length) : name;
  let start: string | undefined;
  if (ref?.kind === 'remote' && r) {
    const short = name.slice(name.indexOf('/') + 1);
    const local = r.refs.find((x) => x.kind === 'branch' && x.upstream === name) ?? r.refs.find((x) => x.kind === 'branch' && x.name === short);
    if (local) target = local.name;
    else [target, start] = [short, name];
  }
  if (r?.refs.some((x) => x.kind === 'branch' && x.current && x.name === target)) return toast(`Already on ${target}`, 'info');
  const id = liveId();
  void mutate(
    `Checkout ${target}`,
    (p) => (start ? client.createBranch(p, target, start, true) : client.checkout(p, target)),
    () => toast(start ? `Checked out ${target} (tracks ${start})` : `Checked out ${target}`, 'success'),
    {
      failAction: (message) =>
        CHANGES_IN_THE_WAY.test(message)
          ? {
              label: 'Stash, switch and reapply',
              run: () => {
                if (liveId() !== id) return toast(`Switch back to ${liveInfo(id)?.name ?? 'that repository'} first`, 'info');
                void checkoutWithStash(target, start);
              },
            }
          : undefined,
      undo: (c) => switchBack(`Checkout ${target}`, start ? (c.result as { name?: string })?.name ?? target : undefined)(c),
      moves: true,
    },
  );
}
/** Fork's "stash and reapply": the local changes go to the stash, the branch is checked out, the changes come back */
export async function checkoutWithStash(target: string, start?: string) {
  let res: { stashed: boolean; reapplied: boolean; output: string } | undefined;
  const ok = await mutate(
    `Checkout ${target}`,
    async (p) => {
      res = await client.checkoutWithStash(p, target, start);
    },
    undefined,
    { undo: switchBack(`Checkout ${target}`), moves: true },
  );
  if (!ok || !res) return;
  if (!res.stashed || res.reapplied) toast(`Checked out ${target}${res.stashed ? '; local changes reapplied' : ''}`, 'success');
  else toast(`Checked out ${target}, but the local changes conflict with it`, 'error', `Resolve the conflicts in the working tree; the changes also stay in the stash until you drop it.\n\n${res.output}`);
}
/**
 * The Checkout dialog's choice: switch (or create the tracking branch), the local changes stashed around it when
 * asked, a merge or rebase of the counterpart on the way. Undo switches back when nothing was merged in.
 */
export async function switchBranch(opts: SwitchOptions) {
  const what = opts.integrate ? `${opts.integrate.mode === 'merge' ? 'merged' : 'rebased onto'} ${opts.integrate.from}` : '';
  let res: { name: string; stashed: boolean; reapplied: boolean; stopped: boolean; output: string } | undefined;
  const ok = await mutate(
    `Checkout ${opts.ref}`,
    async (p) => {
      res = await client.switchBranch(p, opts);
      return res;
    },
    undefined,
    {
      undo: opts.integrate ? undefined : (c) => switchBack(`Checkout ${opts.ref}`, opts.start ? c.result?.name ?? opts.ref : undefined)(c),
      moves: true,
      // kept in the working tree and git refused: the same switch with every change (new files too) stashed
      failAction: (message) => {
        if (!CHANGES_IN_THE_WAY.test(message)) return undefined;
        const id = liveId();
        return {
          label: 'Stash, switch and reapply',
          run: () => {
            if (liveId() !== id) return toast(`Switch back to ${liveInfo(id)?.name ?? 'that repository'} first`, 'info');
            void switchBranch({ ...opts, stash: true, untracked: true });
          },
        };
      },
    },
  );
  if (!ok || !res) return;
  const name = res.name;
  if (res.stopped) toast(`Checked out ${name}; the ${opts.integrate!.mode} stopped on conflicts`, 'error', `Resolve them in Changes, then continue or abort the ${opts.integrate!.mode}.${res.output ? `\n\n${res.output}` : ''}`);
  else if (res.stashed && !res.reapplied) toast(`Checked out ${name}, but the local changes conflict with it`, 'error', `Resolve the conflicts in the working tree; the changes also stay in the stash until you drop it.\n\n${res.output}`);
  else toast(`Checked out ${name}${opts.start ? ` (tracks ${opts.start})` : ''}${what ? `, ${what}` : ''}${res.stashed ? '; local changes reapplied' : ''}`, 'success');
}
export function createBranch(name: string, sha: Sha, doCheckout: boolean) {
  closeDialog();
  if (!name.trim()) return;
  let made = name;
  void mutate(
    `Create branch ${name}`,
    async (p) => {
      made = (await client.createBranch(p, name, sha || 'HEAD', doCheckout)).name ?? name;
    },
    // the name it got: on a case-insensitive disk an existing folder keeps its spelling
    () => toast(made === name ? `Created branch ${made}` : `Created branch ${made}`, 'success', made === name ? undefined : `“${name.split('/').slice(0, -1).join('/')}/” already exists as “${made.split('/').slice(0, -1).join('/')}/”: on this disk names differing only in case are one folder`),
    {
      undo: (c) => {
        if (doCheckout) return switchBack(`Create branch ${made}`, made)(c);
        const ref = repoState()?.refs.find((x) => x.kind === 'branch' && x.name === made);
        return ref ? { label: `Create branch ${made}`, run: (q: string) => client.deleteRefAt(q, `refs/heads/${made}`, ref.sha) } : null;
      },
      moves: doCheckout,
    },
  );
}
export function deleteBranch(name: string, remote = false) {
  const r = repoState();
  const ref = r?.refs.find((x) => x.name === name);
  if (!ref) return;
  if (ref.current) return toast('Cannot delete the current branch', 'error');
  const isRemote = ref.kind === 'remote';
  // with `remote`: the branch on the server that goes too (its upstream, or the same name on origin)
  const twin = remote && r ? remoteTwin(r.refs, r.remotes, ref) : undefined;
  if (remote && !twin) return toast(`${name} is on no remote`, 'info', 'Only the local branch can be deleted.');
  confirm(`Delete ${isRemote ? 'remote branch' : 'branch'} ${name}?`, twin ? `${twin} is deleted on the server too. Unmerged commits become unreachable.` : isRemote ? `${name} is deleted on the server.` : 'Unmerged commits become unreachable.', () => {
    if (isRemote) {
      // a remote branch: only `git push <remote> --delete`, there is no local branch to remove
      const [rm, ...rest] = name.split('/');
      void mutate(`Delete ${name}`, (p) => client.deleteRemoteBranch(p, rm, rest.join('/')), () => toast(`Deleted ${name}`, 'success'));
    } else
      void mutate(`Delete ${name}`, (p) => client.deleteBranch(p, name, true, twin && r ? upstreamRemote(r, twin) : undefined), () => toast(twin ? `Deleted ${name} and ${twin}` : `Deleted ${name}`, 'success'), {
        undo: () => ({
          label: `Delete branch ${name}${remote ? ' (the remote one stays deleted)' : ''}`,
          run: async (q: string) => {
            await client.restoreRef(q, `refs/heads/${name}`, ref.sha);
            if (ref.upstream && !remote) await client.setUpstream(q, name, ref.upstream).catch(() => {});
          },
        }),
      });
  }, 'Delete', true);
}
/**
 * Several branches at once (the sidebar's ⌘/Shift selection): local ones (optionally with their remote branches,
 * optionally even unmerged) and remote ones. One summary; whatever git refused goes to the error dialog with why.
 */
export async function deleteBranchesBatch(names: string[], opts: { force: boolean; withRemote: boolean }) {
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r) return;
  closeDialog();
  const kind = new Map(r.refs.map((x) => [x.name, x]));
  const locals = names.filter((n) => kind.get(n)?.kind === 'branch' && !kind.get(n)?.current);
  const remotes = names.filter((n) => kind.get(n)?.kind === 'remote');
  const total = locals.length + remotes.length;
  const done: string[] = [];
  const failed: { name: string; error: string }[] = [];
  const take = (res?: { done: string[]; failed: { name: string; error: string }[] }) => {
    if (!res) return;
    done.push(...res.done);
    failed.push(...res.failed);
  };
  setState({ operation: { label: `Deleting ${total} branches`, progress: 0.3, log: [] } });
  try {
    if (locals.length) take(await guard('Delete branches', () => client.deleteBranches(pathOf(id), locals, opts.force, opts.withRemote)));
    if (remotes.length) take(await guard('Delete remote branches', () => client.deleteRemoteBranches(pathOf(id), remotes)));
  } finally {
    publishOps(false);
  }
  updateRepo({ refSelection: [], refAnchor: null }, id);
  await guard('Refresh', () => refresh(id));
  const list = (xs: string[]) => (xs.length > 6 ? `${xs.slice(0, 6).join(', ')} and ${xs.length - 6} more` : xs.join(', '));
  // a remote twin picked as well as its local branch is reported once
  done.splice(0, done.length, ...new Set(done));
  if (done.length) toast(`Deleted ${done.length} branch${done.length === 1 ? '' : 'es'}`, 'success', list(done));
  // the local ones come back where they were, with their upstreams (deleted remote branches stay deleted)
  const back = done.map((n) => kind.get(n)).filter((x): x is NonNullable<typeof x> => !!x && x.kind === 'branch');
  if (back.length)
    pushUndo(id, {
      label: `Delete ${back.length} branch${back.length === 1 ? '' : 'es'}${opts.withRemote || remotes.length ? ' (remote ones stay deleted)' : ''}`,
      head: repoState(id)?.head ?? '',
      run: async (q) => {
        for (const b of back) {
          await client.restoreRef(q, `refs/heads/${b.name}`, b.sha);
          if (b.upstream && !opts.withRemote) await client.setUpstream(q, b.name, b.upstream).catch(() => {});
        }
      },
    });
  // git's advice lines ("hint: If you are sure…") repeat for every branch: one reason per branch is enough
  const reason = (e: string) =>
    e
      .split('\n')
      .filter((l) => !/^hint:/.test(l.trim()))
      .join('\n  ')
      .replace(/^error: /, '');
  const unmerged = failed.filter((f) => /not fully merged/.test(f.error)).map((f) => f.name);
  if (failed.length)
    toast(
      `${failed.length} of ${total} branches not deleted`,
      'error',
      failed.map((f) => `${f.name}\n  ${reason(f.error)}`).join('\n\n'),
      // the unmerged ones are one click away from going too
      unmerged.length
        ? {
            label: `Delete ${unmerged.length} unmerged anyway`,
            run: () => {
              // only in the repository they belong to
              if (liveId() !== id) return toast(`Switch back to ${liveInfo(id)?.name ?? 'that repository'} first`, 'info');
              void deleteBranchesBatch(unmerged, { force: true, withRemote: opts.withRemote });
            },
          }
        : undefined,
    );
}
/** an action that waits in a repository's queue is dropped (a running one finishes) */
export function cancelQueued(id: number) {
  // the offline demo's (negative ids)
  if (id < 0) return cancelMockOp(id);
  void guard('Cancel', () => client.cancelQueued(id));
}
/**
 * Stops the action that runs now (a checkout, a merge, a discard of thousands of files…): its git is killed, as ⌃C in
 * a terminal — git cleans up its locks; what it had done by then stays (a discard puts back what it had moved). Asked
 * first.
 */
export function stopQueued(id: number, label: string) {
  confirm(`Stop ${label}?`, `git is stopped where it is, as ${keyLabel('⌃C')} in a terminal: what it has done by then stays done (a discard puts back the files it had moved aside). Undo, Abort or the command again can follow.`, () => cancelQueued(id), 'Stop', true);
}
/**
 * A lock file that another git process left behind (it crashed, or was killed): deleting it lets the waiting actions
 * run. Asked first; the engine refuses while the file still changes.
 */
export function removeStaleLock(repoPath: string, lock: string) {
  const name = lock.split('/').pop() ?? lock;
  confirm(`Delete ${name}?`, `It has not changed for a while, so the git process that created it has probably crashed. If git is still running in this repository (a terminal, an IDE, another client), wait for it instead.\n\n${lock}`, () => {
    void guard(`Delete ${name}`, async () => {
      const r = await client.removeLock(repoPath, name);
      toast(r.removed ? `Deleted ${name}` : `${name} is already gone`, 'success');
    });
  }, 'Delete', true);
}
/** the selected local branches to the first remote in one push; each gets it as its upstream */
export function pushBranchesBatch(names: string[]) {
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r) return;
  const locals = names.filter((n) => r.refs.some((x) => x.name === n && x.kind === 'branch'));
  if (!locals.length) return;
  const remote = r.remotes.find((x) => x.name === 'origin')?.name ?? r.remotes[0]?.name ?? 'origin';
  void guard('Push branches', async () => track(await client.pushBranches(pathOf(id), locals, remote), `Pushing ${locals.length} branches to ${remote}`));
}
export function renameBranch(oldName: string, newName: string) {
  void mutate('Rename branch', (p) => client.renameBranch(p, oldName, newName), undefined, { undo: (c) => ({ label: `Rename ${oldName} → ${c.result?.name ?? newName}`, run: (q: string) => client.renameBranch(q, c.result?.name ?? newName, oldName) }) });
}
/**
 * A tag at `sha`; annotated with the message typed (the name when none was: git wants one). "Push" sends this tag
 * alone to `remote` (it used to push every local tag, `push --tags`).
 */
export function createTag(name: string, sha: Sha, annotated: boolean, pushIt: boolean, message?: string, remote?: string) {
  closeDialog();
  if (!name.trim()) return;
  const id = liveId();
  // the message typed in the dialog (it used to be dropped: every annotated tag said just its name)
  void mutate(`Tag ${name}`, (p) => client.createTag(p, name, sha, annotated ? message?.trim() || name : undefined), () => {
    toast(`Created tag ${name}`, 'success');
    const to = remote ?? repoState(id ?? undefined)?.remotes[0]?.name;
    if (pushIt && id && to) void guard('Push tag', async () => track(await client.pushTag(pathOf(id), name, to), `Pushing tag ${name} to ${to}`));
  });
}
export function deleteTag(name: string) {
  confirm(`Delete tag ${name}?`, 'The tag is removed locally only.', () => void mutate(`Delete tag ${name}`, (p) => client.deleteTag(p, name), undefined, { undo: (c) => (c.result?.sha ? { label: `Delete tag ${name}`, run: (q: string) => client.restoreRef(q, `refs/tags/${name}`, c.result.sha) } : null) }), 'Delete', true);
}
export function merge(source: string, opts: { noFf?: boolean; squash?: boolean } = {}) {
  closeDialog();
  void mutate(
    `Merge ${source}`,
    async (p) => {
      const r = await client.merge(p, source, opts);
      if (r.conflicts) toast('Merge stopped on conflicts', 'error', 'resolve files in Changes, then commit');
      // a squash makes no commit: its changes wait, staged, for one
      else if (opts.squash) toast(`Squashed ${source} into the staged changes`, 'success', 'commit them in Changes');
      else toast(`Merged ${source}`, 'success');
    },
    undefined,
    { undo: moveBack(`Merge ${source}`), moves: true },
  );
}
/**
 * `onto`: a branch, a tag or a commit id. The dialog's options: local changes stashed around it (`--autostash`, on
 * unless unticked), merges kept (`--rebase-merges`; not with an interactive list, which is a flat one).
 */
export function rebase(onto: string, todo?: RebaseTodo[], opts: { autostash?: boolean; preserveMerges?: boolean } = {}) {
  closeDialog();
  const autostash = opts.autostash ?? true;
  // a commit id (rebase onto a commit without a branch) reads as its short form
  const what = /^[0-9a-f]{40,64}$/.test(onto) ? onto.slice(0, 7) : onto;
  void mutate(
    `Rebase onto ${what}`,
    async (p) => {
      const r = todo
        ? await client.rebaseInteractive(p, onto, todo.map((t) => ({ sha: t.sha, action: t.action, message: t.message })) as RebaseTodoItem[], { autostash })
        : await client.rebase(p, onto, { autostash, ...(opts.preserveMerges ? { preserveMerges: true } : {}) });
      if (r.conflicts) toast('Rebase stopped on conflicts', 'error', 'resolve, stage, then Continue in the status bar');
      else toast(`Rebased onto ${what}`, 'success');
    },
    undefined,
    { undo: moveBack(`Rebase onto ${what}`), moves: true },
  );
}
export function rebaseContinue() {
  void mutate('Continue rebase', (p) => client.rebaseContinue(p));
}
/**
 * The status panel's Continue: the rebase, cherry-pick or revert goes on once its conflicts are resolved and
 * staged; stopping on the next commit's conflicts says so instead of failing.
 */
export function continueOp() {
  const kind = repoState()?.opKind;
  const what = kind && kind !== 'none' ? kind : 'rebase';
  void mutate(`Continue ${what}`, async (p) => {
    const r = await client.continueOp(p);
    if (r.conflicts) toast(`${what[0].toUpperCase()}${what.slice(1)} stopped on conflicts again`, 'error', 'resolve the files in Changes, stage them, then Continue');
    else if (r.settled && !r.settled.popped) toast(`Continued ${what}, but the local changes set aside for it conflict`, 'error', `Resolve them in the working tree; they also stay in the stash until you drop it.\n\n${r.settled.output}`);
    else toast(`Continued ${what}${r.settled?.popped ? '; local changes put back' : ''}`, 'success');
  });
}
/**
 * Abort of the merge, rebase, cherry-pick or revert that stopped: back to where it started, all of it — the commit,
 * the local changes of that moment (and the stash Prong set them aside in), nothing made since. When git refuses
 * and the start is not known (it was begun outside Prong), the error offers to go back anyway, after asking.
 */
export function abortOp(force = false) {
  const kind = repoState()?.opKind;
  const what = kind && kind !== 'none' ? kind : 'merge';
  const id = liveId();
  void mutate(
    `Abort ${what}`,
    async (p) => {
      const r = await client.abortOp(p, force);
      toast(`Aborted the ${what}${r.popped ? '; local changes put back' : r.restored ? '; local changes as they were' : ''}`, 'success', r.output || undefined);
      return r;
    },
    undefined,
    {
      failAction: (message) =>
        /git could not abort/.test(message)
          ? {
              label: 'Abort anyway',
              run: () => {
                if (liveId() !== id) return toast(`Switch back to ${liveInfo(id)?.name ?? 'that repository'} first`, 'info');
                confirm(`Abort the ${what} anyway?`, 'The working tree goes back to where it started: every change made since — resolutions, edits — is dropped. This cannot be undone.', () => abortOp(true), 'Abort anyway', true);
              },
            }
          : undefined,
    },
  );
}
export const rebaseAbort = () => abortOp();
/** the merge, cherry-pick or revert that stopped on conflicts goes back (the engine aborts whichever runs) */
export const mergeAbort = () => abortOp();
export function cherryPick(sha: Sha) {
  void mutate(
    'Cherry-pick',
    async (p) => {
      const r = await client.cherryPick(p, sha);
      toast(r.conflicts ? 'Cherry-pick stopped on conflicts' : `Cherry-picked ${sha.slice(0, 7)}`, r.conflicts ? 'error' : 'success');
    },
    undefined,
    { undo: moveBack(`Cherry-pick ${sha.slice(0, 7)}`), moves: true },
  );
}
export function revert(sha: Sha) {
  void mutate(
    'Revert',
    async (p) => {
      const r = await client.revert(p, sha);
      toast(r.conflicts ? 'Revert stopped on conflicts' : `Reverted ${sha.slice(0, 7)}`, r.conflicts ? 'error' : 'success');
    },
    undefined,
    { undo: moveBack(`Revert ${sha.slice(0, 7)}`), moves: true },
  );
}
export function reset(sha: Sha, mode: 'soft' | 'mixed' | 'hard') {
  closeDialog();
  void mutate(`Reset (${mode})`, (p) => client.reset(p, sha, mode), () => toast(`Reset (${mode}) to ${sha.slice(0, 7)}`, 'success'), {
    // back where it was: soft and mixed restore what they changed; after a hard reset the dropped local changes stay gone
    undo: (c) =>
      c.before.head && c.before.head !== c.after.head
        ? { label: `Reset (${mode}) to ${sha.slice(0, 7)}`, moves: true, run: (q: string) => client.reset(q, c.before.head, mode === 'hard' ? 'keep' : mode) }
        : null,
    moves: true,
  });
}
export function stash(message: string, keepStaged: boolean, includeUntracked: boolean) {
  closeDialog();
  let made = true;
  void mutate('Stash', async (p) => {
    const r = await client.stashPush(p, message, keepStaged, includeUntracked);
    made = !!r?.sha;
    return r;
  }, () =>
    // git says "No local changes to save" and makes none (only new files, and "include untracked" was off)
    made ? toast('Saved working directory to stash', 'success') : toast('Nothing to stash', 'info', includeUntracked ? 'There are no local changes.' : 'Only new (untracked) files are changed: tick “Include untracked files” to stash them.'), {
    undo: (c) => (c.result?.sha ? { label: `Stash${message ? ` “${message}”` : ''}`, run: (q: string) => client.stashPopCommit(q, c.result.sha) } : null),
  });
}
export function applyStash(index: number, pop: boolean) {
  void mutate(pop ? 'Pop stash' : 'Apply stash', (p) => client.stashApply(p, index, pop), () => updateRepo((r) => ({ section: 'changes', selectedArea: 'unstaged', selectedFile: r.unstaged[0]?.path ?? null, selectedStash: null })));
}
/** "Branch from stash": a branch where the stash was made, checked out, with the stash applied (and dropped) */
export function stashBranch(name: string, index: number) {
  closeDialog();
  if (!name.trim()) return;
  let made = name;
  void mutate(
    `Branch ${name} from stash`,
    async (p) => {
      made = (await client.stashBranch(p, name, index)).name ?? name;
    },
    () => {
      toast(`Created ${made} from the stash; its changes are in the working copy`, 'success');
      updateRepo((r) => ({ section: 'changes', selectedArea: 'unstaged', selectedStash: null, selectedFile: r.unstaged[0]?.path ?? null }));
    },
    { moves: true },
  );
}
export function dropStash(index: number) {
  confirm('Drop stash?', 'The stash leaves the list (Undo puts it back).', () =>
    void mutate('Drop stash', (p) => client.stashDrop(p, index), () => updateRepo((r) => ({ selectedStash: null, selectedArea: 'commit', selectedCommit: r.head })), {
      undo: (c) => (c.result?.sha ? { label: `Drop stash${c.result.message ? ` “${c.result.message}”` : ''}`, run: (q: string) => client.stashStore(q, c.result.sha, c.result.message) } : null),
    }), 'Drop', true);
}

export { openRepo };

// =====================================================================================
// Engine-backed services beyond git: workspaces, settings, accounts, ssh, system, agent.
// =====================================================================================


export function engineOnline() {
  return getState().engine.online;
}

// ---------- ui preferences ----------

const UI_KEY = 'prong.ui';
let uiTimer: ReturnType<typeof setTimeout> | null = null;
let uiPatch: Partial<UiSettings> = {};
/** Remembers theme / scale / list-tree / diff mode / sidebar width: engine settings, mirrored in local storage. */
export function persistUi(patch: Partial<UiSettings>) {
  uiPatch = { ...uiPatch, ...patch };
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(UI_KEY, JSON.stringify({ ...(readLocalUi() ?? {}), ...uiPatch }));
  } catch {
    /* storage unavailable */
  }
  if (uiTimer) clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    const p = uiPatch;
    uiPatch = {};
    uiTimer = null;
    if (!engineOnline()) return;
    void client.saveSettings({ ui: p } as Partial<ServerSettings>).then((next) => setState({ serverSettings: next })).catch(() => {});
  }, 300);
}
export function readLocalUi(): Partial<UiSettings> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(UI_KEY);
    return raw ? (JSON.parse(raw) as Partial<UiSettings>) : null;
  } catch {
    return null;
  }
}
/** Before the engine answers: local mirror of the preferences (web dev without an engine keeps them too). */
export function applyLocalUi() {
  const ui = readLocalUi();
  if (ui) applyUiPrefs(ui);
}

/** Pull persisted workspaces, settings, accounts and keys from the engine (called from bootstrap). */
export async function syncServerState() {
  const [ws, settings, accounts, keys, agentCheck] = await Promise.all([client.workspaces(), client.settings(), client.accounts().catch(() => []), client.sshKeys().catch(() => []), client.agentCheck().catch(() => null)]);
  setState((s) => {
    const byId = new Map(s.workspaces.map((w) => [w.id, w]));
    const merged: Workspace[] = ws.map((w) => ({ ...(byId.get(w.id) ?? {}), id: w.id, name: w.name, rootPath: w.rootPath, scanDepth: w.scanDepth }));
    for (const w of s.workspaces) if (!merged.some((m) => m.id === w.id)) merged.push(w);
    const activeWorkspace = merged.some((w) => w.id === s.activeWorkspace) ? s.activeWorkspace : merged[0]?.id ?? 'work';
    return {
      workspaces: merged,
      activeWorkspace,
      serverSettings: settings,
      accounts: accounts.map(toAccount),
      sshKeys: keys.map(toKey),
      agentAvailable: agentCheck,
      agent: { ...s.agent, settings: { ...s.agent.settings, provider: settings.agent.provider, model: settings.agent.model ?? '', cliPath: settings.agent.cliPath ?? '', sourcesPath: settings.agent.sourcesPath ?? '', askBeforeApply: settings.agent.askBeforeApply, autoRollbackOnBuildError: settings.agent.autoRollbackOnBuildError, fullAccess: settings.agent.fullAccess !== false, connected: !!agentCheck?.ok, cliVersion: agentCheck?.version?.replace(/\s*\(Claude Code\)/, '') ?? '' } },
    };
  });
  // the engine's copy of the UI preferences wins over the local mirror
  if (settings.ui) applyUiPrefs(settings.ui);
  void loadAppVersions();
  // whether the accounts' sign-ins still work (GitHub is asked once per start)
  void checkAccounts();
  // workspaces with a root folder are rescanned on start
  for (const w of ws) if (w.rootPath) void scanWorkspace(w.id, false);
}

const toAccount = (a: { id: string; host: string; login: string; name: string; avatar?: string; orgs: string[] }): GitHubAccount => ({ id: a.id, host: a.host, login: a.login, name: a.name, orgs: a.orgs, avatarColor: '#e8b23b', avatar: a.avatar });
const toKey = (k: { name: string; type: string; fingerprint: string; publicKey: string; inAgent: boolean; hasPassphrase: boolean | null }): SshKey => ({ id: k.name, name: k.name, type: k.type, fingerprint: k.fingerprint, publicKey: k.publicKey, inAgent: k.inAgent, addedToGitHub: false, hasPassphrase: k.hasPassphrase });

// ---------- workspaces ----------

export async function persistWorkspaces() {
  if (!engineOnline()) return;
  const list = getState().workspaces.map((w) => ({ id: w.id, name: w.name, rootPath: w.rootPath, scanDepth: w.scanDepth }));
  await client.saveWorkspaces(list).catch((e) => toast('Could not save workspaces', 'error', String(e?.message ?? e)));
}

export async function setWorkspaceRoot(id: string, rootPath: string | undefined, scanDepth = 3) {
  setState((s) => ({ workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, rootPath: rootPath || undefined, scanDepth } : w)) }));
  await persistWorkspaces();
  if (rootPath) await scanWorkspace(id, true);
}

/** Scans the workspace folder, registers new repositories with the engine and merges them into the list. */
export async function scanWorkspace(id: string, announce = true) {
  const ws = getState().workspaces.find((w) => w.id === id);
  if (!ws?.rootPath || !engineOnline()) return;
  setState({ scanning: id });
  try {
    const found = await client.scan(ws.rootPath, ws.scanDepth ?? 3, { workspace: id });
    const known = await client.listRepos();
    setState((s) => {
      const existing = new Map(s.repos.map((r) => [r.path, r]));
      const added: RepoInfo[] = [];
      const byPath = new Map(known.map((k) => [k.path, k]));
      for (const k of known) {
        if (existing.has(k.path)) continue;
        added.push({ id: `live:${k.path}`, name: k.name, workspace: k.workspace, workspaces: k.workspaces, path: k.path, currentBranch: k.branch ?? '', changes: 0, lastOpened: k.lastOpened, pinned: k.pinned, live: true });
      }
      // entries the engine dropped (nested checkouts, folders gone) leave the list and their tabs;
      // workspace membership (own workspace + workspaces whose scans find it) follows the engine
      const kept = s.repos
        .filter((r) => !r.live || !r.path || byPath.has(r.path))
        .map((r) => {
          const k = r.live && r.path ? byPath.get(r.path) : undefined;
          return k ? { ...r, workspace: k.workspace, workspaces: k.workspaces } : r;
        });
      const keptIds = new Set(kept.map((r) => r.id));
      const tabs = s.tabs.filter((t) => keptIds.has(t));
      const activeTab = s.activeTab && keptIds.has(s.activeTab) ? s.activeTab : tabs[0] ?? null;
      return { repos: [...kept, ...added], tabs, activeTab, scanning: null };
    });
    if (announce) toast(`Scanned ${ws.rootPath}`, 'success', `${found.filter((f) => !f.nested).length} repositories`);
  } catch (e: any) {
    setState({ scanning: null });
    toast('Scan failed', 'error', String(e?.message ?? e));
  }
}

/** Choose the workspace root folder: native picker inside Prong.app, the workspace dialog elsewhere. */
export async function chooseWorkspaceRoot(wsId: string) {
  const { desktop, pickFolder } = await import('../desktop');
  const { openDialog } = await import('./store');
  if (!desktop()) {
    openDialog({ type: 'workspace', id: wsId });
    return;
  }
  const picked = await pickFolder('Choose a folder: its subfolders are scanned for git repositories', 'Scan');
  if (picked) await setWorkspaceRoot(wsId, picked, 3);
}

// ---------- settings ----------

export async function saveSettings(patch: Partial<ServerSettings>) {
  if (!engineOnline()) {
    setState((s) => ({ serverSettings: { ...(s.serverSettings as ServerSettings), ...patch } }));
    return;
  }
  const next = await client.saveSettings(patch).catch((e) => {
    toast('Could not save settings', 'error', String(e?.message ?? e));
    return null;
  });
  if (next) setState({ serverSettings: next });
}

export async function readGlobalIdentity(): Promise<{ name: string; email: string }> {
  const p = liveInfo()?.path ?? getState().repos.find((r) => r.live)?.path;
  if (!p || !engineOnline()) return { name: '', email: '' };
  const [name, email] = await Promise.all([client.globalConfig(p, 'user.name'), client.globalConfig(p, 'user.email')]);
  return { name: name ?? '', email: email ?? '' };
}
/** who the active repository's commits are made as: git's own answer (the repository's identity, else the global one) */
export async function readCommitIdentity(): Promise<{ name: string; email: string }> {
  const p = liveInfo()?.path;
  if (!p || !engineOnline()) return { name: '', email: '' };
  const [name, email] = await Promise.all([client.config(p, 'user.name').catch(() => null), client.config(p, 'user.email').catch(() => null)]);
  return { name: name ?? '', email: email ?? '' };
}
export async function writeGlobalIdentity(name: string, email: string) {
  const p = liveInfo()?.path ?? getState().repos.find((r) => r.live)?.path;
  if (!p || !engineOnline()) return;
  await guard('Save identity', async () => {
    await client.setGlobalConfig(p, 'user.name', name);
    await client.setGlobalConfig(p, 'user.email', email);
    toast('Git identity saved', 'success');
  });
}
/** whether commits of the repository are signed: git's own setting (the repository's, else the global one) */
export async function readSignCommits(): Promise<boolean> {
  const p = liveInfo()?.path;
  if (!p || !engineOnline()) return false;
  const v = await client.config(p, 'commit.gpgsign').catch(() => null);
  return /^(true|yes|on|1)$/i.test(v ?? '');
}
/** signing on or off for the active repository (its own commit.gpgsign); false when it could not be set */
export async function setSignCommits(on: boolean): Promise<boolean> {
  const p = liveInfo()?.path;
  if (!p) return false;
  const ok = await guard('commit.gpgsign', async () => (await client.setConfig(p, 'commit.gpgsign', on ? 'true' : 'false'), true));
  await saveSettings({ signCommits: on });
  return !!ok;
}

// ---------- accounts & ssh ----------

export async function refreshAccounts() {
  const list = await client.accounts().catch(() => []);
  setState({ accounts: list.map(toAccount) });
  void checkAccounts();
}
/**
 * Whether each account's sign-in still works: GitHub is asked once (a token that has run out is renewed on the way
 * when it can be). An expired one says "Sign in again" where the account is shown, instead of failing later.
 */
export async function checkAccounts() {
  const ids = getState().accounts.map((a) => a.id);
  if (!ids.length || !engineOnline()) return;
  setState((s) => ({ accountStatus: { ...s.accountStatus, ...Object.fromEntries(ids.map((id) => [id, { state: 'checking' as const }])) } }));
  const res = await client.checkAccounts().catch(() => null);
  setState((s) => ({ accountStatus: { ...s.accountStatus, ...Object.fromEntries(ids.map((id) => [id, res?.[id] ?? { state: 'error' as const, message: 'The engine did not answer' }])) } }));
}
export async function addAccount(host: string, token: string) {
  const a = await guard('GitHub sign-in', () => client.addAccount(host, token));
  if (!a) return false;
  await refreshAccounts();
  toast(`Signed in as ${a.login}`, 'success', `${a.host} · token stored in ${PHRASES.secretStore}`);
  return true;
}
export async function removeAccount(id: string) {
  await guard('Remove account', () => client.removeAccount(id));
  await refreshAccounts();
}
/** every repository the account can see, page by page (100 each, at most 3 000) */
export async function githubRepos(accountId: string): Promise<GhRepo[]> {
  const all: GhRepo[] = [];
  for (let page = 1; page <= 30; page++) {
    const part = await guard('GitHub repositories', () => client.githubRepos(accountId, page));
    if (!part) break;
    all.push(...part);
    if (part.length < 100) break;
  }
  return all;
}
export async function githubAccess(accountId: string) {
  return client.githubAccess(accountId).catch(() => null);
}
export async function refreshSshKeys() {
  const keys = await client.sshKeys().catch(() => []);
  setState((s) => ({ sshKeys: keys.map((k) => ({ ...toKey(k), addedToGitHub: s.sshKeys.find((x) => x.id === k.name)?.addedToGitHub ?? false })) }));
}
export async function generateKey(name: string, type: 'ed25519' | 'rsa' | 'ecdsa', passphrase: string): Promise<boolean> {
  const r = await guard('ssh-keygen', () => client.sshGenerate(name, type, passphrase, ''));
  if (r) {
    toast(`Generated ${r.file}`, 'success');
    await refreshSshKeys();
  }
  return !!r;
}
export async function addKeyToAgent(name: string) {
  // the call answers nothing: `undefined` was taken for a failure, so success said nothing and the list stayed
  const ok = await guard('ssh-add', () => client.sshAgentAdd(name).then(() => true));
  if (ok) {
    toast(`Added ${name} to ssh-agent`, 'success');
    await refreshSshKeys();
  }
}
export function testSsh(host = 'github.com') {
  void guard('ssh test', async () => track(await client.sshTest(host), `Testing ssh to ${host}`));
}
export async function uploadKeyToGitHub(accountId: string, key: SshKey) {
  const r = await guard('Upload key', () => client.githubAddKey(accountId, `Prong · ${key.name}`, key.publicKey));
  if (r) {
    setState((s) => ({ sshKeys: s.sshKeys.map((k) => (k.id === key.id ? { ...k, addedToGitHub: true } : k)) }));
    toast('Public key added to GitHub', 'success');
  }
}
/** `cancelled`: the user left the sign-in (Cancel, the dialog closed): GitHub is not asked any more */
export async function deviceFlow(clientId: string, host: string, onCode: (code: string, url: string) => void, cancelled: () => boolean = () => false): Promise<boolean> {
  const start = await guard('Device flow', () => client.githubDeviceStart(clientId, host));
  if (!start || cancelled()) return false;
  onCode(start.user_code, start.verification_uri);
  // the code goes to the clipboard and the verification page opens by itself: paste, approve, done
  copyText(start.user_code);
  void openUrl(start.verification_uri).catch(() => {});
  const deadline = Date.now() + start.expires_in * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, (start.interval + 1) * 1000));
    // Cancel used to only hide the code: the polling went on, and signed in or failed minutes later
    if (cancelled()) return false;
    const p: { done: boolean; account?: { login: string }; error?: string } = await client.githubDevicePoll(clientId, start.device_code, host).catch(() => ({ done: false, error: 'network' }));
    if (p.done) {
      await refreshAccounts();
      toast(`Signed in as ${p.account?.login}`, 'success');
      return true;
    }
    if (p.error && p.error !== 'authorization_pending' && p.error !== 'slow_down') {
      toast('Device flow failed', 'error', p.error);
      return false;
    }
  }
  toast('Device code expired', 'error');
  return false;
}

// ---------- system ----------

function editorApp() {
  return getState().serverSettings?.editor || 'Visual Studio Code';
}
/** a file as it is in a commit (`rev`: its id, or "stash@{n}"), opened in the editor: the engine extracts that version */
export function openFileAt(rev: string, file: string) {
  const id = liveId();
  if (!id) return;
  void guard('Open in editor', async () => {
    const f = await client.blobFile(pathOf(id), rev, file);
    await client.systemOpen(f.path, editorApp());
  });
}
export function openInEditor(path: string) {
  void guard('Open in editor', () => client.systemOpen(path, editorApp()));
}
export function openInDiffTool(path: string) {
  const s = getState().serverSettings;
  void guard('Open in diff tool', () => client.systemOpen(path, s?.diffTool || editorApp()));
}
export function revealPath(path: string) {
  void guard('Reveal', () => client.systemReveal(path));
}
export function openTerminalAt(path: string) {
  void guard('Open terminal', () => client.systemTerminal(path, getState().serverSettings?.terminal));
}
/** absolute path of a file inside the active live repository */
export function absPath(rel: string) {
  const p = liveInfo()?.path;
  return p ? `${p}/${rel}` : rel;
}
/** Opens a URL in the default browser: the native shell inside Prong.app, a new tab on the web, the engine otherwise. */
export async function openUrl(url: string) {
  const { desktop, openExternal } = await import('../desktop');
  if (desktop()) {
    await openExternal(url);
    return;
  }
  if (typeof window !== 'undefined' && window.open) {
    // no "noopener" feature: with it window.open returns null even when the tab opened, and the link was opened a
    // second time by the engine
    const w = window.open(url, '_blank');
    if (w) {
      try {
        w.opener = null;
      } catch {
        /* a cross-origin window: nothing to cut */
      }
      return;
    }
  }
  await guard('Open link', () => client.systemOpen(url, ''));
}
/**
 * Copies text and says so only once it is copied: the clipboard API refuses without permission (a promise that
 * rejected unseen, "Copied" shown anyway and an "Unexpected error" after it); then a selected text field and the
 * copy command, and only if both fail an error.
 */
export function copyText(text: string) {
  const done = () => toast('Copied', 'info', text.length > 60 ? text.slice(0, 60) + '…' : text);
  const fallback = () => {
    let ok = false;
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
    if (ok) done();
    else toast('Could not copy to the clipboard', 'error', text);
  };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) return void navigator.clipboard.writeText(text).then(done, fallback);
  } catch {
    /* clipboard unavailable: the fallback below */
  }
  if (typeof document !== 'undefined') fallback();
  else done();
}
export function addToGitignore(pattern: string) {
  void mutate('Add to .gitignore', (p) => client.appendIgnore(p, pattern), () => toast(`Added ${pattern} to .gitignore`, 'success'));
}

// ---------- search ----------

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
/**
 * The search field changed. The list filters what is loaded at once; the engine searches the whole history a
 * moment after the typing stops (it used to find nothing older than the first page). Cleared, the commit picked
 * among the results stays selected and the list goes to it, read down to it when it is deep.
 */
export function searchCommitsSoon(id = liveId()) {
  if (searchTimer) clearTimeout(searchTimer);
  const r = repoState(id ?? undefined);
  if (!id || !r || r.historyPath) return;
  const q = r.search.trim();
  if (!q) {
    searchSeq++;
    const sel = r.selectedArea === 'commit' ? r.selectedCommit : null;
    const loaded = (list?: Commit[] | null) => !!sel && !!list?.some((c) => c.sha === sel);
    if (!sel || !r.searchResults) return void (r.searchResults && updateRepo({ searchResults: null }, id));
    if (loaded(r.filteredCommits ?? r.commits)) return void updateRepo({ searchResults: null, reveal: { sha: sel, nonce: nextRevealNonce() } }, id);
    void revealCommit(sel).finally(() => updateRepo({ searchResults: null }, id));
    return;
  }
  if (r.searchResults?.q !== q) updateRepo({ searchResults: { q, commits: null, more: false } }, id);
  searchTimer = setTimeout(() => void searchCommits(id), 250);
}
export async function searchCommits(id = liveId()) {
  const r = repoState(id ?? undefined);
  if (!id || !r || r.historyPath) return;
  const q = r.search.trim();
  if (!q) return;
  const seq = ++searchSeq;
  // within the branch filter, as the list
  const revs = filterRevs(r.graphFilter);
  const res = revs && revs.length === 0 ? { commits: [], scanned: 0, more: false } : await client.searchLog(pathOf(id), q, revs ?? undefined, 300).catch((e) => (toast('Search failed', 'error', String(e?.message ?? e)), null));
  if (seq !== searchSeq || repoState(id)?.search.trim() !== q) return;
  updateRepo({ searchResults: res ? { q, commits: res.commits, more: res.more } : null }, id);
}

// ---------- history, blame, paging ----------

export async function showFileHistory(file: string) {
  const id = liveId();
  if (!id) return;
  // from a commit's file list the history runs down from that commit (it may be on another branch)
  const r = repoState(id);
  const from = r?.selectedArea === 'commit' && r.selectedCommit ? r.selectedCommit : undefined;
  // no commits yet (undefined): the list says it is loading, not that none touch the file
  updateRepo({ historyPath: file, historyCommits: undefined, section: 'commits', selectedArea: 'commit', blame: null }, id);
  const commits = await guard('File history', () => client.logFile(pathOf(id), file, 300, from));
  // a failed read says so (guard) and leaves the history it was opened from
  if (!commits) return void updateRepo({ historyPath: null, historyCommits: [] }, id);
  updateRepo({ historyCommits: commits, selectedCommit: commits[0]?.sha ?? null, selectedFile: file }, id);
  if (commits[0]) await ensureCommitFiles(id, commits[0].sha);
}
export function clearFileHistory() {
  updateRepo({ historyPath: null, historyCommits: [] });
}
export async function showBlame(file: string) {
  const id = liveId();
  if (!id) return;
  // from a commit's file list: the file as it is in that commit (it may not exist in the working copy)
  const r = repoState(id);
  const rev = r?.selectedArea === 'commit' && r.selectedCommit ? r.selectedCommit : undefined;
  updateRepo({ blame: { path: file, lines: [], loading: true } }, id);
  const lines = await guard('Blame', () => client.blame(pathOf(id), file, rev));
  // a failed blame says so (guard) and closes the panel instead of leaving "loading…" over the diff
  updateRepo({ blame: lines ? { path: file, lines } : null }, id);
}
export function closeBlame() {
  updateRepo({ blame: null });
}
export async function loadMoreCommits() {
  const id = liveId();
  const r = repoState(id ?? undefined);
  if (!id || !r || r.loadingMore || r.historyPath) return;
  if (r.filteredCommits) {
    // the branch-filtered history pages too
    const revs = filterRevs(r.graphFilter);
    if (r.filterExhausted || !revs?.length) return;
    updateRepo({ loadingMore: true }, id);
    const page = await guard('Load more', () => client.logPage(pathOf(id), r.filteredCommits!.length, 300, revs));
    updateRepo((rr) => ({ loadingMore: false, filterExhausted: !page || page.length < 300, filteredCommits: page && rr.filteredCommits ? appendNew(rr.filteredCommits, page) : rr.filteredCommits }), id);
    return;
  }
  if (r.logExhausted) return;
  updateRepo({ loadingMore: true }, id);
  const page = await guard('Load more', () => client.logPage(pathOf(id), r.commits.length, 300));
  updateRepo((rr) => ({ loadingMore: false, logExhausted: !page || page.length < 300, commits: page ? appendNew(rr.commits, page) : rr.commits }), id);
}

/** Branch filter for live repos: ask git for the reachable set instead of filtering the loaded page. */
export async function applyGraphFilter(id?: string) {
  const rid = id ?? liveId();
  const r = repoState(rid ?? undefined);
  if (!rid || !r) return;
  const revs = filterRevs(r.graphFilter);
  const research = () => repoState(rid)?.search.trim() && void searchCommits(rid);
  if (!revs) {
    updateRepo({ filteredCommits: null, filterExhausted: false }, rid);
    research();
    return;
  }
  if (revs.length === 0) {
    updateRepo({ filteredCommits: [], filterExhausted: true }, rid);
    research();
    return;
  }
  const commits = await guard('Filter history', () => client.logPage(pathOf(rid), 0, 300, revs));
  if (commits) updateRepo({ filteredCommits: commits, filterExhausted: commits.length < 300 }, rid);
  // a search under way looks within the new filter
  research();
}

// ---------- submodules ----------

export async function loadSubmodules(id?: string) {
  const rid = id ?? liveId();
  if (!rid) return;
  const subs = await client.submodules(pathOf(rid)).catch(() => null);
  if (subs) updateRepo({ submodules: subs }, rid);
}
export function updateSubmodules(paths?: string[], recursive = false) {
  const id = liveId();
  if (!id) return;
  void guard('Submodule update', async () => track(await client.submoduleUpdate(pathOf(id), paths, recursive), paths?.length === 1 ? `Updating ${paths[0]}` : 'Updating submodules', () => void loadSubmodules(id)));
}
export function syncSubmodules() {
  void mutate('Submodule sync', (p) => client.submoduleSync(p), () => void loadSubmodules());
}
export function openSubmodule(sub: Submodule) {
  const base = liveInfo()?.path;
  if (base) void openPath(`${base}/${sub.path}`);
}
/**
 * From a submodule change (a commit's file list, Changes): open the submodule's tab and select `sha` in its history,
 * read down to it when it is deep. If the submodule's clone does not have the commit yet, the tab opens and the
 * error dialog says what to do.
 */
export async function openSubmoduleAt(subPath: string, sha?: Sha) {
  const parent = liveInfo();
  if (!parent) return;
  const present = sha ? !!(await client.submoduleCommits(parent.path, subPath, [sha]).catch(() => null))?.[sha] : true;
  await openPath(`${parent.path}/${subPath}`);
  // the submodule did not open (the error is shown), or another tab was picked while it opened: nothing to reveal
  // in whatever is shown now
  const shown = liveInfo()?.path.replace(/\/+$/, '');
  if (!shown || shown === parent.path || !shown.endsWith(`/${subPath.replace(/\/+$/, '')}`)) return;
  if (!sha) {
    // no commit named (a change in the working copy): what the submodule has checked out
    const head = repoState(liveId() ?? undefined)?.head;
    if (head) await revealCommit(head);
    return;
  }
  if (!present) {
    toast(`${sha.slice(0, 7)} is not in the submodule clone`, 'error', `${subPath} does not have commit ${sha} yet.\nFetch in the submodule, or run "Update to index" in ${parent.name}.`);
    return;
  }
  await revealCommit(sha);
}
/**
 * From a submodule listed for the changes in its own files: its tab opens on Changes, with `file` (a path inside the
 * submodule) shown when given.
 */
export async function openSubmoduleChanges(subPath: string, file?: string) {
  const parent = liveInfo();
  if (!parent) return;
  await openPath(`${parent.path}/${subPath}`);
  const id = liveId();
  if (!id || liveInfo()?.path === parent.path) return; // the submodule did not open (the error is shown)
  setSection('changes');
  const r = repoState(id);
  const area: Area | null = file ? (r?.unstaged.some((f) => f.path === file) ? 'unstaged' : r?.staged.some((f) => f.path === file) ? 'staged' : null) : null;
  if (file && area) {
    updateRepo({ selectedArea: area, selectedFile: file, fileSelection: [] }, id);
    void ensureFileDiff(id, area, file);
  }
}
/** the submodule's commits between two pointers (see the engine's submoduleRange) */
export async function submoduleRange(sub: string, before: string, after: string) {
  const id = liveId();
  if (!id) return null;
  return client.submoduleRange(pathOf(id), sub, before, after, 100).catch(() => null);
}
// ---------- connection (SSH key / account) per repository ----------

export async function connectionInfo() {
  const id = liveId();
  if (!id) return null;
  return guard('Connection settings', () => client.authInfo(pathOf(id)));
}
/** save this repository's connection (null: none of its own; a submodule then uses its parent's) */
export async function setConnection(auth: RepoAuth | null, describe: string) {
  const id = liveId();
  if (!id) return false;
  const ok = await guard('Save connection', () => client.setAuth(pathOf(id), auth));
  if (ok === undefined) return false;
  toast(`${liveInfo(id)?.name}: ${describe}`, 'success', 'fetch, pull and push use it, and so do its submodules unless they have their own');
  return true;
}
export async function testConnection(remote: string, auth?: RepoAuth | null) {
  const id = liveId();
  if (!id) return null;
  return client.testAuth(pathOf(id), remote, auth).catch((e) => ({ ok: false, output: String(e?.message ?? e), describe: '' }));
}

export async function submoduleSubjects(sub: string, shas: string[]) {
  const id = liveId();
  if (!id) return {};
  return (await client.submoduleCommits(pathOf(id), sub, shas).catch(() => ({}))) as Record<string, string>;
}

// ---------- remotes, tags, upstream, detached ----------

export function addRemote(name: string, url: string) {
  closeDialog();
  void mutate(`Add remote ${name}`, (p) => client.addRemote(p, name, url));
}
export function setRemoteUrl(name: string, url: string) {
  closeDialog();
  void mutate(`Edit remote ${name}`, (p) => client.setRemoteUrl(p, name, url));
}
/** Edit remote: a new name (git renames its branches and the upstreams too) and/or a new address */
export function editRemote(name: string, newName: string, url: string) {
  closeDialog();
  const was = repoState()?.remotes.find((r) => r.name === name)?.url;
  void mutate(
    `Edit remote ${name}`,
    async (p) => {
      if (newName !== name) await client.renameRemote(p, name, newName);
      if (url !== was) await client.setRemoteUrl(p, newName, url);
    },
    () => toast(newName !== name ? `Renamed remote ${name} → ${newName}` : `Remote ${name} now points to ${url}`, 'success'),
  );
}
export function removeRemote(name: string) {
  confirm(`Remove remote ${name}?`, 'Remote-tracking branches of this remote are deleted locally.', () => void mutate(`Remove remote ${name}`, (p) => client.removeRemote(p, name)), 'Remove', true);
}
export function pruneRemote(name: string) {
  void mutate(`Prune ${name}`, async (p) => {
    const r = await client.pruneRemote(p, name);
    toast(`Pruned ${name}`, 'success', r.output.split('\n').filter(Boolean).slice(-2).join(' ') || 'nothing to prune');
  });
}
export function pushTag(tag: string) {
  const id = liveId();
  if (!id) return;
  // origin, else the remote there is (the engine used to assume origin)
  const rms = repoState(id)?.remotes ?? [];
  const remote = rms.find((r) => r.name === 'origin')?.name ?? rms[0]?.name;
  if (!remote) return toast('No remote to push to', 'info', 'Add one under Remotes in the sidebar.');
  void guard('Push tag', async () => track(await client.pushTag(pathOf(id), tag, remote), `Pushing tag ${tag} to ${remote}`));
}
export function checkoutDetached(sha: string) {
  void mutate(`Checkout ${sha.slice(0, 7)}`, (p) => client.checkoutDetached(p, sha), () => toast(`Detached HEAD at ${sha.slice(0, 7)}`, 'info'), { undo: switchBack(`Checkout ${sha.slice(0, 7)}`), moves: true });
}
export function setUpstream(branch: string, upstream: string) {
  closeDialog();
  void mutate('Set upstream', (p) => client.setUpstream(p, branch, upstream));
}
export function renameBranchTo(oldName: string, newName: string) {
  closeDialog();
  void mutate('Rename branch', (p) => client.renameBranch(p, oldName, newName), () => toast(`Renamed ${oldName} → ${newName}`, 'success'), {
    undo: (c) => ({ label: `Rename ${oldName} → ${c.result?.name ?? newName}`, run: (q: string) => client.renameBranch(q, c.result?.name ?? newName, oldName) }),
  });
}

// ---------- real agent (Claude Code through the engine) ----------

export function agentReady() {
  const s = getState();
  // signed out (claude auth status said so): a run would only fail on its sign-in; the setup says what to do
  return engineOnline() && !!s.agentAvailable?.ok && s.agentAvailable.signedIn !== false && s.agent.settings.provider === 'anthropic-claude-code';
}

let agentMsgId = 0;
let agentOp: { opId: string; msgId: number; mode: 'repo' | 'app'; prompt: string; cwd: string; retargetable: boolean; before?: Record<string, string>; attachments: string[] } | null = null;
/** the interface rebuild after an app change; its success arrives as the engine's `ui-updated` broadcast */
let rebuildOp: { opId: string; msgId: number | null; versionSha: string | null; cwd: string } | null = null;

function pushAgentMessage(m: Omit<AgentMessage, 'id' | 'time'>) {
  const id = ++agentMsgId + 100000;
  updateAgent((a) => ({ messages: [...a.messages, { ...m, id, time: Date.now() }] }));
  return id;
}
function patchAgentMessage(id: number, fn: (m: AgentMessage) => AgentMessage) {
  updateAgent((a) => ({ messages: a.messages.map((m) => (m.id === id ? fn(m) : m)) }));
}

// ---------- files attached to an agent message ----------

/** at most this many on one message; each up to the engine's limit (25 MB) */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
let attachSeq = 0;
const patchDraft = (id: string, patch: Partial<AgentAttachment>) => updateAgent((a) => ({ attachments: a.attachments.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));

/**
 * Files pasted or dropped on the agent's input: shown at once, kept by the engine (the agent gets their paths and
 * reads them, images included). Without the engine (the demo) they are only shown.
 */
export function attachAgentFiles(files: File[]) {
  const room = MAX_ATTACHMENTS - getState().agent.attachments.length;
  if (room <= 0) return toast(`At most ${MAX_ATTACHMENTS} files on one message`, 'info');
  if (files.length > room) toast(`Only ${room} more file${room === 1 ? '' : 's'} attached: at most ${MAX_ATTACHMENTS} on one message`, 'info');
  for (const f of files.slice(0, room)) {
    const id = `att-${++attachSeq}`;
    const mime = f.type || 'application/octet-stream';
    const name = f.name || (mime.startsWith('image/') ? `pasted-image.${mime.split('/')[1] ?? 'png'}` : 'pasted');
    if (f.size > MAX_ATTACHMENT_BYTES) {
      toast(`${name} is too large to attach`, 'error', `${Math.round(f.size / 1024 / 1024)} MB: the limit is ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
      continue;
    }
    const preview = mime.startsWith('image/') && typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(f) : undefined;
    updateAgent((a) => ({ attachments: [...a.attachments, { id, name, mime, size: f.size, state: engineOnline() ? 'uploading' : 'ready', url: preview }] }));
    if (!engineOnline()) continue;
    void client.uploadAttachment(f, name, mime).then(
      (r) => patchDraft(id, { state: 'ready', file: r.file, name: r.name, url: mime.startsWith('image/') ? client.attachmentUrl(r.file) : undefined }),
      (e) => patchDraft(id, { state: 'failed', error: String(e?.message ?? e) }),
    );
  }
}
export function removeAgentAttachment(id: string) {
  updateAgent((a) => ({ attachments: a.attachments.filter((x) => x.id !== id) }));
}

export async function agentSend(text: string) {
  const s = getState();
  const clean = text.trim();
  const files = s.agent.attachments.filter((x) => x.state === 'ready');
  if ((!clean && !files.length) || s.agent.busy) return;
  if (s.agent.attachments.some((x) => x.state === 'uploading')) return toast('Wait for the attached files to upload', 'info');
  const auto = s.agent.target === 'auto';
  const last = s.agent.session;
  // a reply ("да, сделай", "почему?") goes on where the conversation is: same target, same repository
  const reply = auto && !!last && !mentionsTarget(clean);
  const mode: 'repo' | 'app' = s.agent.target === 'app' ? 'app' : s.agent.target === 'repo' ? 'repo' : reply ? last!.mode : classifyAgentTarget(clean);
  // files only: the agent is asked to look at them
  const ask = clean || 'Посмотри приложенное.';
  pushAgentMessage({ role: 'user', text: clean, target: mode, attachments: files.length ? files : undefined });
  updateAgent({ attachments: [] });
  // a message in the chat continues the conversation (Claude Code remembers it) when it runs in the same place
  await startAgentRun(ask, mode, auto && !reply, '', reply && mode === 'repo' ? last!.cwd : undefined, true, files.map((x) => x.file!).filter(Boolean));
}

/**
 * Starts a Claude Code run; `retargetable` lets the agent bounce an AUTO request to the other target once.
 * `hint` is appended to the prompt the agent sees (not to the recorded version message).
 */
async function startAgentRun(clean: string, mode: 'repo' | 'app', retargetable: boolean, hint = '', repoPath?: string, followUp = false, attachments: string[] = []) {
  const s = getState();
  const cwd = mode === 'repo' ? repoPath ?? liveInfo()?.path : s.agent.settings.sourcesPath;
  // the chat's last session, when it ran in the same place: Claude Code remembers what was said and done
  const last = s.agent.session;
  const resume = followUp && last && last.mode === mode && last.cwd === cwd ? last.id : undefined;
  if (!cwd) {
    // nothing to run in: say so where the user is looking (the bar's notice, or the chat)
    const id = pushAgentMessage({ role: 'agent', text: mode === 'repo' ? 'Откройте репозиторий: команда выполняется в его рабочей папке.' : 'Укажите папку исходников приложения в Settings → App sources: туда агент вносит изменения.', target: mode });
    finishAgentRun(id, { ok: false, error: mode === 'repo' ? 'No repository open' : 'No app sources folder' });
    return;
  }
  updateAgent((a) => ({ busy: true, status: 'Starting Claude Code…', startedAt: a.startedAt ?? Date.now() }));
  const msgId = pushAgentMessage({ role: 'agent', text: '', actions: [], target: mode });
  // app sources: remember what was already changed so the version holds only the agent's edits
  let before: Record<string, string> | undefined;
  if (mode === 'app') {
    const prep = await client.appPrepare(cwd).catch((e) => String(e?.message ?? e));
    if (typeof prep === 'string') {
      patchAgentMessage(msgId, (m) => ({ ...m, text: `⚠ ${prep}` }));
      finishAgentRun(msgId, { ok: false, error: prep });
      return;
    }
    before = prep.before;
  }
  const op = await guard('Agent', () => client.agentRun(clean + hint, cwd, mode, !s.agent.settings.askBeforeApply, resume, ...(attachments.length ? [attachments] : [])));
  if (!op) {
    patchAgentMessage(msgId, (m) => ({ ...m, text: 'Не удалось запустить Claude Code. Проверьте путь к бинарю в Settings.' }));
    finishAgentRun(msgId, { ok: false, error: 'Claude Code did not start' });
    return;
  }
  agentOp = { opId: op.opId, msgId, mode, prompt: clean, cwd, retargetable, before, attachments };
  claimOp(op.opId);
  // a fetch or pull under way keeps the panel (its Stop stays its own); the agent shows once they are done
  publishOps(false);
}

// ---------- errors explained by the agent ----------

/** the engine labels its explanation runs so; they are the error window's, not an operation in the status bar */
const EXPLAIN_LABEL = 'Explaining:';
const explainOps = new Map<string, { id: number; key: string }>();
/** events of a run that came before the request's answer named it */
const explainEarly = new Map<string, OpEvent[]>();
/** the same error again (after a minute it is a new entry): its explanation is not asked for twice */
const explained = new Map<string, string>();

/** the language the AI writes in for the user: the one picked in Preferences, else the system's */
export function aiLanguage(): string {
  const set = getState().serverSettings?.language;
  return set && set !== 'auto' ? set : systemLanguage();
}
/** the system's language, by its English name ("Russian") */
export function systemLanguage(): string {
  try {
    const code = (typeof navigator !== 'undefined' && navigator.language) || 'en';
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code.split('-')[0]) ?? 'English';
  } catch {
    return 'English';
  }
}

/**
 * The agent's few words on an error, asked for as its window shows it (or with the window's button): what it is
 * looking at while it works, then the explanation, in the user's language. `again`: asked once more.
 */
export async function explainError(id: number, again = false) {
  const e = getState().errors.find((x) => x.id === id);
  if (!e || (e.explain && !again && e.explain.state !== 'failed')) return;
  if (e.explain?.state === 'running') return;
  const key = `${e.title}\n${e.detail ?? ''}`;
  const known = explained.get(key);
  if (known && !again) return patchErrorExplain(id, { state: 'done', text: known });
  if (!agentReady()) return patchErrorExplain(id, { state: 'failed', text: 'Claude Code is not set up: install it, or set its path in Settings → Agent.' });
  patchErrorExplain(id, { state: 'running', step: 'Starting…' });
  const s = getState();
  const info = e.repo ? s.repos.find((r) => r.live && r.path === e.repo) : null;
  const branch = info ? s.repoStates[info.id]?.refs.find((r) => r.kind === 'branch' && r.current)?.name : undefined;
  const context = info ? `Repository: ${info.path}${branch ? `, current branch ${branch}` : ''}.` : undefined;
  try {
    const op = await client.agentExplain({ title: e.title, detail: e.detail, repo: e.repo, context, language: aiLanguage() });
    explainOps.set(op.opId, { id, key });
    patchErrorExplain(id, { state: 'running', step: 'Reading the error…', opId: op.opId });
    const early = explainEarly.get(op.opId) ?? [];
    explainEarly.delete(op.opId);
    for (const ev of early) handleExplainEvent(ev);
  } catch (err: any) {
    patchErrorExplain(id, { state: 'failed', text: String(err?.message ?? err) });
  }
}

/** stops an explanation under way */
export function stopExplaining(id: number) {
  const op = getState().errors.find((x) => x.id === id)?.explain?.opId;
  if (op) void client.cancelOp(op).catch(() => {});
}

function handleExplainEvent(e: OpEvent): boolean {
  const run = explainOps.get(e.opId);
  if (!run) {
    if (!e.label?.startsWith(EXPLAIN_LABEL)) return false;
    const list = explainEarly.get(e.opId) ?? [];
    list.push(e);
    explainEarly.set(e.opId, list.slice(-50));
    return true;
  }
  const cur = () => getState().errors.find((x) => x.id === run.id)?.explain;
  if (e.line) {
    const i = e.line.indexOf(':');
    const kind = e.line.slice(0, i);
    const payload = e.line.slice(i + 1);
    const now = cur();
    if (kind === 'result') {
      try {
        const text = String(JSON.parse(payload).text ?? '').trim();
        if (text) {
          explained.set(run.key, text);
          patchErrorExplain(run.id, { state: 'done', text });
        }
      } catch {
        /* not the engine's line */
      }
    } else if (now?.state === 'running' && kind === 'tool') patchErrorExplain(run.id, { ...now, step: `Looking at ${payload.replace(/^Bash\s+/, '').trim()}` });
    else if (now?.state === 'running' && kind === 'text') patchErrorExplain(run.id, { ...now, step: 'Writing the explanation…' });
  }
  if (e.done) {
    explainOps.delete(e.opId);
    const now = cur();
    if (now?.state === 'running') patchErrorExplain(run.id, { state: 'failed', text: e.error === 'Stopped' || e.error === 'Cancelled' ? 'Stopped.' : e.error || 'The agent gave no answer.' });
  }
  return true;
}

/** what an error window hands to the agent */
export interface Problem {
  title: string;
  /** git's output, a stack */
  detail?: string;
  /** the repository it happened in (path); the active one when not given */
  repo?: string;
  /** Prong itself failed (a crash): looked into in the app's sources, as a change to the app */
  app?: boolean;
  /** more of what was going on (the remote and the connection that was tried…) */
  context?: string;
}

/** lines of the output the chat shows with the question */
const SHOWN_LINES = 12;
const FENCE = '```';
/** the agent sees the start and the end of a long output (where git puts the cause) */
function clip(text: string, max = 8000) {
  return text.length > max ? `${text.slice(0, 3000)}\n…\n${text.slice(-(max - 3000))}` : text;
}

/**
 * "Ask AI" in an error window: the problem goes to Claude Code with what it needs — what failed, the output or the
 * stack, the repository and its branch — and the chat opens on the run. A git failure is looked into in its
 * repository (the agent runs git and reads there); a crash of Prong in Prong's sources, as a change to the app.
 */
export function askAgentAbout(p: Problem) {
  const s = getState();
  if (!agentReady()) return toast('Claude Code is not available', 'info', 'Set it up with the set up agent button next to AGENT, or set the path to claude in Settings → Agent.');
  if (s.agent.busy) {
    openAgentChat();
    // said in the chat as well: while the agent runs, the status panel shows the run, not this notice
    pushAgentMessage({ role: 'system', text: `Агент занят другим запросом, вопрос «${p.title}» не отправлен. Дождитесь ответа или остановите агента (■) и нажмите Ask AI ещё раз.` });
    return toast('The agent is busy with another request', 'info', 'Wait for it to finish, or stop it in the chat.');
  }
  const info = p.app ? null : (p.repo ? s.repos.find((r) => r.live && r.path === p.repo) : liveInfo()) ?? null;
  const repo = p.app ? undefined : info?.path ?? p.repo;
  const branch = info ? s.repoStates[info.id]?.refs.find((r) => r.kind === 'branch' && r.current)?.name : undefined;
  const output = (p.detail ?? '').trim();
  const lines = output ? output.split('\n') : [];
  // the chat shows the start of the output; the agent gets all of it (the start and the end of a long one)
  const more = lines.length > SHOWN_LINES ? `\n… ${lines.length - SHOWN_LINES} more lines` : '';
  const shown = lines.slice(0, SHOWN_LINES).join('\n').replace(/`{3,}/g, '´´´');
  const where = [info ? `\`${info.name}\`` : repo ? `\`${repo}\`` : '', branch ? `ветка \`${branch}\`` : ''].filter(Boolean).join(' · ');
  const ask = [
    p.app ? 'Prong сломался — найди причину в исходниках и исправь.' : 'Разберись с ошибкой и исправь, если это безопасно.',
    `**${p.title}**${where ? `\n${where}` : ''}`,
    shown ? `${FENCE}text\n${shown}${more}\n${FENCE}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const facts = [repo && `Репозиторий: ${repo}${branch ? `, текущая ветка ${branch}` : ''}.`, p.context, more && `Полный вывод:\n${FENCE}\n${clip(output)}\n${FENCE}`].filter(Boolean).join('\n\n');
  const rules = p.app
    ? 'Исправь код так, чтобы это не повторялось, и проверь сборку (npx tsc --noEmit).'
    : 'Сначала выясни причину (git status, git config, git log, git ls-remote и т.п.). Исправь сам, если это безопасно: без потери коммитов и локальных изменений, без force-push и переписывания опубликованной истории. Если исправление рискованное или нужно моё решение — ничего не меняй, а предложи команды.';
  const answer = `Ответ: первой строкой жирным — итог; затем «### Причина» и «### Что сделано» короткими пунктами; если от меня что-то нужно — «### Что сделать вам» с командами в блоке ${FENCE}sh.`;
  openAgentChat();
  pushAgentMessage({ role: 'user', text: ask, target: p.app ? 'app' : 'repo' });
  void startAgentRun(ask, p.app ? 'app' : 'repo', false, `\n\n${[facts, rules, answer].filter(Boolean).join('\n\n')}`, repo);
}

/** Stops the running agent (the engine kills Claude Code and the tools it started). */
export async function agentStop() {
  if (!agentOp) return;
  updateAgent({ status: 'Stopping…' });
  await client.cancelOp(agentOp.opId).catch(() => {});
}

/** Called from the SSE handler for events that belong to the running agent op. Returns true when consumed. */
export function handleAgentEvent(e: OpEvent): boolean {
  if (!agentOp || e.opId !== agentOp.opId) return false;
  const { msgId, mode, prompt, cwd, retargetable, before, attachments } = agentOp;
  if (e.line) {
    const i = e.line.indexOf(':');
    const kind = e.line.slice(0, i);
    const payload = e.line.slice(i + 1);
    const status = statusFromEvent(kind, payload);
    if (status) updateAgent({ status });
    if (kind === 'text') patchAgentMessage(msgId, (m) => ({ ...m, text: m.text ? `${m.text}\n${payload}` : payload }));
    else if (kind === 'tool') patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), payload].slice(-30) }));
    else if (kind === 'status') patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), `· ${payload}`] }));
    else if (kind === 'result') {
      try {
        const r = JSON.parse(payload) as { text: string; costUsd?: number; sessionId?: string };
        patchAgentMessage(msgId, (m) => ({ ...m, text: r.text || m.text, actions: [...(m.actions ?? []), r.costUsd !== undefined ? `cost $${r.costUsd.toFixed(3)}` : 'done'] }));
        if (r.sessionId) updateAgent({ session: { id: r.sessionId, mode, cwd } });
      } catch {
        /* ignore */
      }
    }
  }
  if (e.done) {
    agentOp = null;
    // a fetch or push started meanwhile is still running: the panel goes back to it
    publishOps(false);
    // the agent recognised a request for the other target: run it there (once, AUTO mode only)
    // the agent may answer with a target marker instead of doing the work
    const marker = !e.error ? (RETARGET_MARKER.exec(getState().agent.messages.find((m) => m.id === msgId)?.text ?? '')?.[1] as 'repo' | 'app' | undefined) : undefined;
    if (marker && retargetable) {
      if (marker === mode) {
        // it named the target it is already in: ask once more, plainly
        patchAgentMessage(msgId, (m) => ({ ...m, text: 'Агент сослался на текущую цель, повторяю запрос…' }));
        updateAgent({ status: 'Asking again…' });
        void startAgentRun(prompt, mode, false, mode === 'app' ? "\n\n(You are already working in Prong's own sources: make this change here.)" : "\n\n(This is the user's repository: do this here.)", undefined, false, attachments);
      } else {
        patchAgentMessage(msgId, (m) => ({ ...m, text: marker === 'app' ? 'Это задача про интерфейс Prong, запускаю в исходниках приложения…' : 'Это задача про репозиторий, запускаю в его рабочей папке…', target: marker }));
        updateAgent({ status: marker === 'app' ? 'Switching to the app sources…' : 'Switching to the repository…' });
        void startAgentRun(prompt, marker, false, '', undefined, false, attachments);
      }
      return true;
    }
    if (marker) {
      // second time, or a target the user pinned: nothing was done, say so instead of reporting success
      patchAgentMessage(msgId, (m) => ({ ...m, text: marker === mode ? 'Агент не выполнил запрос.' : `Агент считает, что это задача для цели «${marker}». Переключите цель и повторите.` }));
      finishAgentRun(msgId, { ok: false, error: 'The agent did not act' });
      return true;
    }
    if (e.error) {
      patchAgentMessage(msgId, (m) => ({ ...m, text: (m.text ? m.text + '\n' : '') + `⚠ ${e.error}` }));
      finishAgentRun(msgId, { ok: false, error: e.error });
    } else if (mode === 'app') void applyAppChange(msgId, prompt, cwd, before ?? {});
    else {
      const id = liveId();
      if (id) void refresh(id).catch(() => {});
      finishAgentRun(msgId, { ok: true });
    }
  }
  return true;
}

/**
 * After an app-mode run: the agent's edits become a version (a commit in the sources' log), then the desktop
 * app rebuilds its interface and every window reloads into it. Behind a dev server Metro reloads by itself.
 */
async function applyAppChange(msgId: number, prompt: string, cwd: string, before: Record<string, string>) {
  updateAgent({ status: 'Recording the version…' });
  let v: { sha: string; files: string[] } | null;
  try {
    v = await client.appRecord(cwd, prompt, before);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), `⚠ version not recorded: ${msg}`] }));
    finishAgentRun(msgId, { ok: false, error: `Could not record the version: ${msg}` });
    return;
  }
  // the desktop app builds itself: what it says now (the agent may have run macos/build.sh, an engine may be stale)
  const canRestart = getState().engine.ui === 'static' && !!getState().engine.canRestart;
  const health = canRestart ? await client.health().catch(() => null) : null;
  if (!v) {
    // asked to rebuild or restart Prong, the agent built it without editing anything: the restart is what is left
    if (health?.newerBuild) {
      await rebuildApp(msgId, null);
      return;
    }
    patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), 'no source changes'] }));
    finishAgentRun(msgId, { ok: true, noChanges: true });
    return;
  }
  await loadAppVersions();
  const version = getState().agent.versions.find((x) => x.sha === v!.sha);
  patchAgentMessage(msgId, (m) => ({ ...m, versionId: version?.id, actions: [...(m.actions ?? []), `version v${version?.n ?? '?'} · ${v!.files.join(', ')}`] }));
  // the engine or the window changed (now or before, unbuilt), or the agent built the app: the whole app is built
  // (unless the agent's build is newer than the sources) and Prong restarts into it, the chat kept
  const appChange = v.files.some((f) => /^(server|macos)\//.test(f));
  if (canRestart && (appChange || health?.newerBuild || health?.engineStale)) {
    await rebuildApp(msgId, v.sha);
    return;
  }
  // a change to the engine: the rebuild below only makes the interface, so the app has to be built again for it
  if (v.files.some((f) => f.startsWith('server/')) && getState().engine.ui === 'static') {
    patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), '⚠ engine change: rebuild the app to run it'] }));
    setState((s) => ({ engine: { ...s.engine, stale: true } }));
    toast('The engine changed', 'info', ENGINE_REBUILD);
  }
  if (getState().engine.ui !== 'static') {
    finishAgentRun(msgId, { ok: true });
    return;
  }
  await startRebuild(msgId, v.sha, cwd);
}

async function startRebuild(msgId: number | null, versionSha: string | null, cwd: string) {
  updateAgent((a) => (msgId ? { status: 'Rebuilding the interface…' } : a));
  const op = await client.appRebuild(cwd).catch((e) => ({ opId: null as string | null, skipped: undefined as string | undefined, error: String(e?.message ?? e) }));
  if (!op.opId) {
    const error = 'error' in op ? op.error : undefined;
    if (msgId) finishAgentRun(msgId, error ? { ok: false, error: `Interface build failed: ${error}` } : { ok: true });
    else if (error) toast('Interface build failed', 'error', error);
    return;
  }
  rebuildOp = { opId: op.opId, msgId, versionSha, cwd };
  claimOp(op.opId);
  if (!msgId) setState({ operation: { label: 'Rebuilding the interface', progress: 0, log: [] } });
}

/** Rebuilds the interface from the current sources (after reverting or re-applying versions). */
export async function rebuildInterface() {
  const src = getState().agent.settings.sourcesPath;
  if (!src || !engineOnline() || getState().engine.ui !== 'static') return;
  await startRebuild(null, null, src);
}

/** Progress and failure of the rebuild; success comes as `ui-updated`. */
function onRebuildEvent(e: OpEvent) {
  const ro = rebuildOp!;
  if (!e.done) return;
  rebuildOp = null;
  publishOps(false);
  if (!e.error) return;
  void (async () => {
    let text = `⚠ Interface build failed: ${e.error}`;
    // a change that does not build is taken back so the next build works again
    if (getState().agent.settings.autoRollbackOnBuildError && ro.versionSha) {
      const back = await client.appRevert(ro.cwd, ro.versionSha).catch(() => null);
      await loadAppVersions();
      if (back) text += ' · the change was rolled back';
    }
    if (ro.msgId) {
      patchAgentMessage(ro.msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), text] }));
      finishAgentRun(ro.msgId, { ok: false, error: 'Interface build failed' });
    } else toast('Interface build failed', 'error', String(e.error));
  })();
}

/** The engine serves a new interface build: finish the run that caused it, keep the session, reload. */
function onUiUpdated() {
  if (rebuildOp?.msgId) finishAgentRun(rebuildOp.msgId, { ok: true });
  rebuildOp = null;
  persistSession();
  if (Platform.OS === 'web' && typeof location !== 'undefined') setTimeout(() => location.reload(), 150);
}

/** the build of the whole app after a change to the engine or the window; Prong restarts into it once it is done */
let appBuildOp: { opId: string; msgId: number | null; versionSha: string | null; cwd: string } | null = null;

/**
 * Prong builds itself (macos/build.sh in the sources: the engine, the window and the interface) and restarts into
 * the build, the agent chat handed over. After an agent run its message shows the build's steps and ends the run;
 * from Settings (msgId null) the operation panel does. A build already newer than the sources is not made again.
 */
export async function rebuildApp(msgId: number | null = null, versionSha: string | null = null) {
  const cwd = getState().agent.settings.sourcesPath;
  if (!cwd || !engineOnline() || appBuildOp) {
    // a build already under way (from Settings) restarts Prong anyway: the run itself is over
    if (msgId) finishAgentRun(msgId, { ok: true });
    return;
  }
  setState((s) => ({ engine: { ...s.engine, rebuilding: true } }));
  if (msgId) updateAgent({ status: 'Building Prong.app…' });
  const op = await client.appBuild(cwd, true).catch((e) => ({ opId: null as string | null, skipped: undefined as string | undefined, error: String(e?.message ?? e) }));
  if ('error' in op && op.error) return appBuildFailed(msgId, versionSha, cwd, op.error);
  // the agent built it itself: only the restart is left
  if (!op.opId) return restartApp(msgId, false);
  appBuildOp = { opId: op.opId, msgId, versionSha, cwd };
  claimOp(op.opId);
  if (!msgId) setState({ operation: { label: 'Building Prong', progress: 0, log: [] } });
}

/** the build's steps ("▸ web build") in the run's status or the operation panel; then the restart or the failure */
function onAppBuildEvent(e: OpEvent) {
  const b = appBuildOp!;
  if (e.line) {
    const step = /^▸\s*(.+)/.exec(e.line)?.[1];
    if (b.msgId && step) updateAgent({ status: `Building Prong.app: ${step}` });
    if (!b.msgId) setState((s) => (s.operation ? { operation: { ...s.operation, log: [...s.operation.log, e.line!].slice(-200) } } : {}));
  }
  if (!e.done) return;
  appBuildOp = null;
  if (!b.msgId) publishOps(false);
  if (e.error) void appBuildFailed(b.msgId, b.versionSha, b.cwd, e.error);
  else void restartApp(b.msgId, true);
}

/** a build that failed leaves the running Prong as it was; the change that broke it is rolled back if so set */
async function appBuildFailed(msgId: number | null, versionSha: string | null, cwd: string, error: string) {
  setState((s) => ({ engine: { ...s.engine, rebuilding: false } }));
  const stopped = error === 'Stopped';
  let text = stopped ? 'Prong.app build stopped' : `⚠ Prong.app build failed: ${error.replace(/^Prong\.app build failed:\s*/, '').split('\n').filter((l) => l.trim() && !/^▸/.test(l)).slice(-2).join(' · ')}`;
  if (!stopped && getState().agent.settings.autoRollbackOnBuildError && versionSha) {
    const back = await client.appRevert(cwd, versionSha).catch(() => null);
    await loadAppVersions();
    if (back) text += ' · the change was rolled back';
  }
  if (msgId) {
    patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), text] }));
    finishAgentRun(msgId, { ok: false, error: stopped ? 'Stopped' : 'Prong.app build failed' });
  } else if (!stopped) toast('Prong.app build failed', 'error', error);
}

/** Prong quits and opens the new build (the engine does both); the chat goes over to the next instance */
export async function restartApp(msgId: number | null = null, built = true) {
  const cwd = getState().agent.settings.sourcesPath;
  if (msgId) {
    patchAgentMessage(msgId, (m) => ({ ...m, actions: [...(m.actions ?? []), built ? 'Prong.app rebuilt · restarting into it' : 'Prong.app built by the agent · restarting into it'] }));
    finishAgentRun(msgId, { ok: true, title: 'Prong rebuilt' });
  }
  const data = { ...sessionData(), restarted: true };
  persistSession();
  // the panel of a pull or a download that is still running stays: the restart waits for it
  if (!longOps.length) setState({ operation: { label: 'Restarting Prong', progress: 1, log: [] } });
  try {
    const r = await client.appRestart(cwd, data);
    if (r.restarting) {
      if (r.waiting) toast('Prong restarts when the work in progress is done', 'info', r.waitingFor?.length ? `Waiting for: ${r.waitingFor.join(', ')}` : `${r.waiting} operation(s) still running`);
      return;
    }
    // a dev run: no app to quit; the next start (or a reload) brings the chat back
    setState((s) => ({ engine: { ...s.engine, rebuilding: false } }));
    publishOps(false);
    toast('Prong.app built', 'info', 'This Prong is not the app itself (a dev run): start it again to run the new build.');
  } catch (e: any) {
    setState((s) => ({ engine: { ...s.engine, rebuilding: false } }));
    publishOps(false);
    toast('Could not restart Prong', 'error', String(e?.message ?? e));
  }
}

/** Agent versions come from the sources' log in the engine (they survive reloads and restarts). */
export async function loadAppVersions() {
  const src = getState().agent.settings.sourcesPath;
  if (!src || !engineOnline()) return;
  const list = await client.appVersions(src).catch(() => null);
  if (!list) return;
  updateAgent({
    versions: list.map((v) => ({
      id: parseInt(v.sha.slice(0, 10), 16),
      n: v.n,
      title: v.title,
      prompt: v.prompt,
      time: v.time,
      files: v.files.map((f) => f.path),
      diff: v.files.map((f) => `${f.status} ${f.path}  +${f.additions} −${f.deletions}`).join('\n'),
      patch: {},
      status: v.status,
      build: 'ok',
      sha: v.sha,
      revertSha: v.revertSha,
      sourcesPath: src,
    })),
  });
}

/** Revert = git revert of the version, re-apply = revert of that revert; then the interface is rebuilt. */
export async function setRealVersionStatus(v: AppVersion, status: AppVersion['status'], rebuild = true): Promise<boolean> {
  if (!v.sha || !v.sourcesPath) return false;
  const target = status === 'reverted' ? v.sha : v.revertSha;
  if (!target) return false;
  const r = await guard(status === 'reverted' ? 'Revert version' : 'Re-apply version', () => client.appRevert(v.sourcesPath!, target));
  if (!r) return false;
  await loadAppVersions();
  if (rebuild) await rebuildInterface();
  return true;
}

// ---------- session: across interface reloads and across launches ----------

const SESSION_KEY = 'prong.session';
/** the agent chat comes back only right after an interface reload */
const SESSION_FRESH_MS = 60_000;
/** tabs and branch filters of the last launch, from the engine (`session.json`) */
let savedSession: SavedSession | null = null;

/** Before an interface reload: the agent chat (local) and the durable session (engine), at once. */
/** the agent chat as it goes over a reload or a restart */
function sessionData() {
  const s = getState();
  return {
    at: Date.now(),
    // the panel comes back as it was: open, on the same tab (a revert from Changes reloads the window), as wide
    agent: { messages: s.agent.messages.slice(-200), notices: s.agent.notices, target: s.agent.target, open: s.agent.open, session: s.agent.session, tab: s.agent.tab, width: s.agent.width },
  };
}
export function persistSession() {
  try {
    const data = sessionData();
    if (typeof localStorage !== 'undefined') localStorage.setItem(SESSION_KEY, JSON.stringify(data));
  } catch {
    /* storage unavailable */
  }
  void saveSessionNow();
}
function readSession(): any | null {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(SESSION_KEY) : null;
    const data = raw ? JSON.parse(raw) : null;
    return data && Date.now() - data.at < SESSION_FRESH_MS ? data : null;
  } catch {
    return null;
  }
}
/** At startup, before the engine answers: the agent chat and its notices come back right away. */
export function restoreAgentSession() {
  const data = readSession();
  if (data?.agent) applyAgentSession(data);
}
function applyAgentSession(data: any) {
  const messages: AgentMessage[] = data.agent.messages ?? [];
  agentMsgId = Math.max(agentMsgId, ...messages.map((m) => m.id - 100000).filter((n) => n > 0));
  const tab = ['chat', 'changes', 'settings'].includes(data.agent.tab) ? data.agent.tab : 'chat';
  const width = typeof data.agent.width === 'number' ? data.agent.width : undefined;
  updateAgent((a) => ({ messages, notices: data.agent.notices ?? [], target: data.agent.target ?? 'auto', open: !!data.agent.open, session: data.agent.session ?? null, tab, width: width ?? a.width }));
}
let tabsRestored = false;
/**
 * Once the repositories are known: the workspace, its tabs (and those of the other workspaces) and the active
 * repository come back as they were at the last launch. Tabs of repositories that are gone are dropped; the other
 * tabs load when first shown, each with its saved branch filter.
 */
export async function restoreTabs() {
  if (tabsRestored) return;
  tabsRestored = true;
  if (typeof localStorage !== 'undefined') localStorage.removeItem(SESSION_KEY);
  const data = savedSession;
  if (!data) return;
  const known = new Set(getState().repos.map((r) => r.id));
  const keep = (ids?: string[]) => (ids ?? []).filter((id) => known.has(id));
  const tabs = keep(data.tabs);
  const workspaceTabs: Record<string, { tabs: string[]; activeTab: string | null }> = {};
  for (const [ws, t] of Object.entries(data.workspaceTabs ?? {})) {
    const list = keep(t.tabs);
    workspaceTabs[ws] = { tabs: list, activeTab: t.activeTab && list.includes(t.activeTab) ? t.activeTab : list[0] ?? null };
  }
  let touched = false;
  setState((s) => {
    const savedWs = data.activeWorkspace && s.workspaces.some((w) => w.id === data.activeWorkspace) ? data.activeWorkspace : s.activeWorkspace;
    const all = { ...workspaceTabs, [savedWs]: { tabs, activeTab: data.activeTab && tabs.includes(data.activeTab) ? data.activeTab : null } };
    // a repository the user opened before the session came back (a click on the start screen while the engine was
    // still being asked) stays open and active, after the saved tabs of its workspace; it used to vanish
    touched = s.tabs.length > 0;
    const ws = touched ? s.activeWorkspace : savedWs;
    const mine = all[ws] ?? { tabs: [], activeTab: null };
    delete all[ws];
    return { activeWorkspace: ws, workspaceTabs: all, tabs: [...mine.tabs.filter((t) => !s.tabs.includes(t)), ...s.tabs], activeTab: touched ? s.activeTab : mine.activeTab };
  });
  if (!touched && data.screen === 'repo' && data.activeTab && tabs.includes(data.activeTab)) await openLive(data.activeTab);
}

/**
 * A saved filter meets the repository as it is now: branches deleted since are dropped (git would refuse them),
 * and a filter left with nothing shows everything again. Then the filtered history is read.
 */
async function reapplySavedFilter(id: string) {
  const r = repoState(id);
  if (!r) return;
  const f = r.graphFilter;
  if (f.mode === 'selected') {
    const names = new Set(r.refs.map((x) => x.name));
    const refs = f.refs.filter((n) => names.has(n));
    if (refs.length !== f.refs.length) updateRepo({ graphFilter: refs.length ? { ...f, refs } : { ...f, mode: 'all', refs: [] } }, id);
  }
  if (filterRevs(repoState(id)!.graphFilter)) await applyGraphFilter(id);
}

/** what goes into session.json now */
export function sessionOf(s = getState()): SavedSession {
  const filters = { ...(savedSession?.filters ?? {}) };
  const folds = { ...(savedSession?.folds ?? {}) };
  for (const [id, r] of Object.entries(s.repoStates)) {
    if (!r.live) continue;
    const f = r.graphFilter;
    if (f.mode === 'all' && !f.hideRemotes) delete filters[id];
    else filters[id] = { mode: f.mode, refs: f.refs, hideRemotes: f.hideRemotes };
    // folds that differ from how the sidebar starts (Remotes, Tags, Stashes folded; folders by their size)
    const changed = Object.entries(r.collapsedGroups).filter(([k, v]) => DEFAULT_COLLAPSED_GROUPS[k] !== v);
    if (changed.length) folds[id] = Object.fromEntries(changed);
    else delete folds[id];
  }
  return { activeWorkspace: s.activeWorkspace, screen: s.screen === 'repo' ? 'repo' : 'welcome', tabs: s.tabs, activeTab: s.activeTab, workspaceTabs: s.workspaceTabs, filters, ...(Object.keys(folds).length ? { folds } : {}) };
}
let sessionTimer: ReturnType<typeof setTimeout> | null = null;
let sessionSig = '';
let sessionWatch: (() => void) | null = null;
async function saveSessionNow() {
  if (sessionTimer) clearTimeout(sessionTimer);
  sessionTimer = null;
  if (!savedSession || !engineOnline()) return;
  const data = sessionOf();
  const sig = JSON.stringify(data);
  if (sig === sessionSig) return;
  sessionSig = sig;
  savedSession = data;
  await client.saveSession(data).catch(() => {});
}
/** after the restore: every change of tabs, workspace or a branch filter is saved half a second later */
function startSessionSaving() {
  if (sessionWatch) return;
  sessionSig = JSON.stringify(sessionOf());
  let last: unknown[] = [];
  sessionWatch = subscribe(() => {
    const s = getState();
    // cheap check first: the same objects mean nothing that is saved has changed
    const now = [s.activeWorkspace, s.screen, s.tabs, s.activeTab, s.workspaceTabs, ...Object.values(s.repoStates).flatMap((r) => [r.graphFilter, r.collapsedGroups])];
    if (now.length === last.length && now.every((v, i) => v === last[i])) return;
    last = now;
    if (sessionTimer) clearTimeout(sessionTimer);
    sessionTimer = setTimeout(() => void saveSessionNow(), 500);
  });
}
export const startSessionSavingForTest = () => startSessionSaving();
/** tests: forget what the last launch saved */
export function resetSessionForTest(s: SavedSession | null = null) {
  savedSession = s;
  tabsRestored = false;
  sessionWatch?.();
  sessionWatch = null;
  sessionSig = '';
}

export function workspaceOfPath(p: string) {
  return getState().repos.find((r) => r.path === p)?.workspace;
}

export function asCommits(list: Commit[]) {
  return list;
}
