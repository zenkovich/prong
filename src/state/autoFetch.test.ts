import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_FETCH_MS, autoFetch, client, fetch, fetchOnReturn, handleEventForTest, undoLast } from './live';
import { EMPTY_REPO, getState, setState } from './store';

/** The fetch a repository's tab runs by itself as it comes on screen: when it runs, what it reads after, what it says. */
const A = 'live:/w/a';
const info = (path: string) => ({ id: `live:${path}`, name: path.split('/').pop()!, workspace: 'work', path, currentBranch: 'main', changes: 0, lastOpened: 0, live: true });
const sha = (c: string) => c.repeat(40);
const commit = (c: string, subject: string) => ({ sha: sha(c), parents: [], author: 'A', email: 'a@x', date: 0, subject, refs: [] }) as any;
const remote = { name: 'origin', url: '/o.git' };
const refs = (originMain: string) => [
  { name: 'main', kind: 'branch' as const, sha: sha('a'), current: true, upstream: 'origin/main', behind: originMain === sha('a') ? 0 : 1 },
  { name: 'origin/main', kind: 'remote' as const, sha: originMain },
];
const settings = (autoFetch?: boolean) => ({ editor: '', terminal: '', diffTool: '', pullMode: 'merge', signCommits: false, githubClientId: '', avatars: true, autoFetch, agent: {}, ui: {} }) as any;

/** each test starts long after the last fetch (the module remembers when each repository was fetched) */
let clock = Date.now();
describe('live: background fetch of a tab that opens', () => {
  beforeEach(() => {
    clock += AUTO_FETCH_MS * 10;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    setState({
      engine: { online: true, git: 'git', version: '1' },
      serverSettings: settings(),
      repos: [info('/w/a')],
      tabs: [A],
      activeTab: A,
      screen: 'repo',
      repoStates: { [A]: { ...EMPTY_REPO, id: A, path: '/w/a', live: true, head: sha('a'), refs: refs(sha('a')), remotes: [remote], commits: [commit('a', 'Mine')] } },
      operation: null,
      longOps: [],
      toasts: [],
      errors: [],
      undo: {},
    });
    vi.spyOn(client, 'commitFiles').mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('runs in the background: shown in the panel, no notice at the end, and only the branches and the history are read again', async () => {
    const start = vi.spyOn(client, 'autoFetch').mockResolvedValue({ opId: 'bg1' });
    const full = vi.spyOn(client, 'snapshot');
    const light = vi.spyOn(client, 'refsSnapshot').mockResolvedValue({ refs: refs(sha('b')), head: sha('a'), remotes: [remote], commits: [commit('b', 'Theirs'), commit('a', 'Mine')] });
    await autoFetch(A);
    expect(start).toHaveBeenCalledWith('/w/a', true);
    expect(getState().operation?.label).toBe('Background fetch: a');
    handleEventForTest({ opId: 'bg1', label: 'Background fetch: a', done: true, background: true, changed: true, repo: '/w/a' });
    await vi.waitFor(() => expect(getState().repoStates[A].commits.map((c) => c.subject)).toEqual(['Theirs', 'Mine']));
    expect(light).toHaveBeenCalledWith('/w/a');
    // the working tree was not read again: a fetch does not touch it
    expect(full).not.toHaveBeenCalled();
    expect(getState().repoStates[A].refs.find((r) => r.name === 'origin/main')?.sha).toBe(sha('b'));
    expect(getState().operation).toBeNull();
    expect(getState().toasts).toEqual([]);
  });

  it('a fetch that brought nothing reads nothing', async () => {
    vi.spyOn(client, 'autoFetch').mockResolvedValue({ opId: 'bg2' });
    const light = vi.spyOn(client, 'refsSnapshot');
    const full = vi.spyOn(client, 'snapshot');
    await autoFetch(A);
    handleEventForTest({ opId: 'bg2', label: 'Background fetch: a', done: true, background: true, changed: false, repo: '/w/a' });
    await new Promise((r) => setTimeout(r, 20));
    expect(light).not.toHaveBeenCalled();
    expect(full).not.toHaveBeenCalled();
    expect(getState().toasts).toEqual([]);
  });

  it('not again within minutes, nor right after the user’s own fetch; once the time is up, again', async () => {
    const start = vi.spyOn(client, 'autoFetch').mockResolvedValue({});
    await autoFetch(A);
    await autoFetch(A);
    expect(start).toHaveBeenCalledTimes(1);
    clock += AUTO_FETCH_MS + 1;
    vi.spyOn(client, 'fetch').mockResolvedValue({ opId: 'f1' });
    fetch({});
    handleEventForTest({ opId: 'f1', label: 'Fetching all remotes', done: true });
    await autoFetch(A);
    expect(start).toHaveBeenCalledTimes(1);
    clock += AUTO_FETCH_MS + 1;
    await autoFetch(A);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('nothing is started when it is off, without a remote, offline, or while a fetch of the repository runs', async () => {
    const start = vi.spyOn(client, 'autoFetch').mockResolvedValue({});
    setState({ serverSettings: settings(false) });
    await autoFetch(A);
    setState({ serverSettings: settings(true), repoStates: { [A]: { ...getState().repoStates[A], remotes: [] } } });
    await autoFetch(A);
    setState({ repoStates: { [A]: { ...getState().repoStates[A], remotes: [remote] } }, engine: { online: false, git: '', version: '' } });
    await autoFetch(A);
    setState({ engine: { online: true, git: 'git', version: '1' } });
    vi.spyOn(client, 'fetch').mockResolvedValue({ opId: 'f2' });
    fetch({});
    await vi.waitFor(() => expect(getState().operation?.label).toBe('Fetching all remotes'));
    clock += AUTO_FETCH_MS + 1;
    await autoFetch(A);
    expect(start).not.toHaveBeenCalled();
    handleEventForTest({ opId: 'f2', label: 'Fetching all remotes', done: true });
  });

  it('a failure is said once, quietly, until a fetch works again', async () => {
    vi.spyOn(client, 'autoFetch').mockResolvedValueOnce({ opId: 'bg3' }).mockResolvedValueOnce({ opId: 'bg4' });
    await autoFetch(A);
    handleEventForTest({ opId: 'bg3', label: 'Background fetch: a', done: true, background: true, error: 'Could not resolve host', repo: '/w/a' });
    expect(getState().toasts.map((t) => [t.kind, t.text])).toEqual([['info', 'Background fetch: a failed']]);
    expect(getState().errors).toEqual([]);
    clock += AUTO_FETCH_MS + 1;
    await autoFetch(A);
    handleEventForTest({ opId: 'bg4', label: 'Background fetch: a', done: true, background: true, error: 'Could not resolve host', repo: '/w/a' });
    expect(getState().toasts).toHaveLength(1);
  });

  it('back in the window, the repository on screen fetches as its tab would: not from the start screen, not again within minutes', async () => {
    const start = vi.spyOn(client, 'autoFetch').mockResolvedValue({});
    setState({ screen: 'welcome' });
    fetchOnReturn();
    expect(start).not.toHaveBeenCalled();
    setState({ screen: 'repo' });
    fetchOnReturn();
    // focus, visible again and the shell's signal of one return: one fetch
    fetchOnReturn();
    fetchOnReturn();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith('/w/a', true);
    clock += AUTO_FETCH_MS + 1;
    fetchOnReturn();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('started in another window, it is known by its events alone; Undo does not wait for it', async () => {
    handleEventForTest({ opId: 'bg5', label: 'Background fetch: a', progress: 0, background: true, repo: '/w/a' });
    expect(getState().operation?.label).toBe('Background fetch: a');
    await undoLast(A);
    expect(getState().toasts.map((t) => t.text)).toEqual(['Nothing to undo']);
    vi.spyOn(client, 'refsSnapshot').mockResolvedValue({ refs: refs(sha('c')), head: sha('a'), remotes: [remote], commits: [commit('c', 'Other'), commit('a', 'Mine')] });
    handleEventForTest({ opId: 'bg5', label: 'Background fetch: a', done: true, background: true, changed: true, repo: '/w/a' });
    await vi.waitFor(() => expect(getState().repoStates[A].commits[0].subject).toBe('Other'));
  });
});
