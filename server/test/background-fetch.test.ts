import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi } from '../src/api.js';
import { Repo } from '../src/git/repo.js';

/** The fetch a repository's tab runs by itself: light, outside the action queue, saying whether anything came. */
describe('background fetch', () => {
  let root: string;
  let origin: string;
  let seed: string;
  let work: string;
  let base: string;
  let close: () => void;
  const events: any[] = [];
  const ctrl = new AbortController();
  let stream: Promise<void>;
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const commit = (cwd: string, file: string, msg: string) => {
    writeFileSync(path.join(cwd, file), `${msg}\n`);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', msg);
  };
  const post = async (p: string, body: unknown) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const doneOf = (opId: string) => events.find((e) => e.opId === opId && e.done);
  const waitDone = async (opId: string) => {
    const end = Date.now() + 15000;
    while (!doneOf(opId) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    return doneOf(opId);
  };

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'prong-bgfetch-'));
    process.env.PRONG_STATE_DIR = path.join(root, 'state');
    process.env.PRONG_TEST_MODE = '1';
    origin = path.join(root, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    seed = path.join(root, 'seed');
    execFileSync('git', ['clone', '-q', origin, seed], { stdio: 'pipe' });
    git(seed, 'config', 'commit.gpgsign', 'false');
    commit(seed, 'a.txt', 'a');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    work = path.join(root, 'work');
    execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
    git(work, 'config', 'commit.gpgsign', 'false');
    const { server } = createApi();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
    stream = fetch(base + '/api/events', { signal: ctrl.signal })
      .then(async (r) => {
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value);
          const parts = buf.split('\n\n');
          buf = parts.pop() ?? '';
          for (const p of parts) if (p.startsWith('data: ')) events.push(JSON.parse(p.slice(6)));
        }
      })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
  });
  afterAll(async () => {
    ctrl.abort();
    await stream;
    close();
    rmSync(root, { recursive: true, force: true });
  });

  it('says whether a remote branch or tag came, moved or went; reads refs and history without the status', async () => {
    const repo = new Repo(work);
    expect(await repo.hasRemotes()).toBe(true);
    expect(await repo.backgroundFetch()).toEqual({ changed: false });
    commit(seed, 'b.txt', 'b');
    git(seed, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:refs/heads/side');
    expect(await repo.backgroundFetch()).toEqual({ changed: true });
    expect(git(work, 'rev-parse', 'origin/side')).toBe(git(seed, 'rev-parse', 'HEAD'));
    // a branch deleted on the server goes (pruned): a change too
    git(seed, 'push', '-q', 'origin', ':side');
    expect(await repo.backgroundFetch()).toEqual({ changed: true });
    expect(await repo.backgroundFetch(true)).toEqual({ changed: false });
    const snap = await repo.refsSnapshot();
    expect(Object.keys(snap).sort()).toEqual(['commits', 'head', 'refs', 'remotes']);
    expect(snap.refs.find((r) => r.name === 'origin/main')?.sha).toBe(git(seed, 'rev-parse', 'HEAD'));
    expect(snap.commits[0].subject).toBe('b');
  });

  it('a repository without a remote starts nothing', async () => {
    const lone = path.join(root, 'lone');
    execFileSync('git', ['init', '-q', '-b', 'main', lone]);
    expect(await new Repo(lone).hasRemotes()).toBe(false);
    expect((await post('/api/repo/autoFetch', { path: lone })).body).toEqual({ skipped: 'no remote' });
  });

  it('runs outside the queue (staging does not wait for it), is joined while it runs, and a fetch the user asks for waits for it', async () => {
    commit(seed, 'c.txt', 'c');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    // a slow server: each fetch takes a second
    git(work, 'config', 'remote.origin.uploadpack', 'sleep 1; git-upload-pack');
    try {
      const bg = (await post('/api/repo/autoFetch', { path: work })).body;
      expect(bg.opId).toMatch(/^op/);
      expect((await post('/api/repo/autoFetch', { path: work })).body).toEqual({ opId: bg.opId });
      writeFileSync(path.join(work, 'mine.txt'), 'mine\n');
      expect((await post('/api/repo/stage', { path: work, paths: ['mine.txt'] })).status).toBe(200);
      expect(doneOf(bg.opId)).toBeUndefined();
      const own = (await post('/api/repo/fetch', { path: work })).body;
      // the user's fetch is queued: no background one starts beside it
      expect((await post('/api/repo/autoFetch', { path: work })).body).toEqual({ opId: bg.opId });
      const bgDone = await waitDone(bg.opId);
      expect(bgDone).toMatchObject({ background: true, repo: work, changed: true });
      expect(bgDone.error).toBeUndefined();
      expect((await post('/api/repo/autoFetch', { path: work })).body).toEqual({ skipped: 'busy' });
      const ownDone = await waitDone(own.opId);
      expect(ownDone.error).toBeUndefined();
      expect(ownDone.background).toBeUndefined();
      expect(events.indexOf(bgDone)).toBeLessThan(events.indexOf(ownDone));
      expect(events.filter((e) => e.opId === bg.opId).every((e) => e.background)).toBe(true);
    } finally {
      git(work, 'config', '--unset', 'remote.origin.uploadpack');
    }
    // nothing new: said so
    const again = (await post('/api/repo/autoFetch', { path: work })).body;
    expect((await waitDone(again.opId)).changed).toBe(false);
  });
});
