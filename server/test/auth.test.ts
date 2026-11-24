import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountAuth, hostOwner, resolveAuth, sshAuth, TOKEN_HELPER, validKeyPath } from '../src/auth.js';
import { fetchesSubmodules, Repo, writesWorkTree } from '../src/git/repo.js';

/** How a repository (and its submodules) signs in to remotes: SSH key or account, inherited downwards. */
describe('repository connection', () => {
  let root: string;
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
  const git = (cwd: string, args: string[], extra: Record<string, string> = {}, input?: string) =>
    execFileSync('git', args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', ...extra }, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString();
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'prong-auth-'));
    mkdirSync(path.join(root, 'ssh'));
    writeFileSync(path.join(root, 'ssh/work_key'), 'not a real key\n');
    writeFileSync(path.join(root, 'ssh/work_key.pub'), 'ssh-ed25519 AAAA test\n');
    process.env.PRONG_SSH_DIR = path.join(root, 'ssh');
  });
  afterAll(() => {
    delete process.env.PRONG_SSH_DIR;
    Repo.auth = null;
    Repo.authOwners = null;
    rmSync(root, { recursive: true, force: true });
  });

  it('a submodule inherits its parent’s setting; its own wins; a sibling folder with the same prefix does not', () => {
    const repos = [
      { path: '/w/homescapes', auth: { kind: 'ssh' as const, key: 'plrx' } },
      { path: '/w/homescapes/libs/own', auth: { kind: 'account' as const, account: 'github.com:me' } },
      { path: '/w/homescapes/libs/plain', auth: { kind: 'default' as const } },
      { path: '/w/other' },
    ];
    expect(resolveAuth(repos, '/w/homescapes')).toEqual({ auth: { kind: 'ssh', key: 'plrx' }, from: '/w/homescapes' });
    expect(resolveAuth(repos, '/w/homescapes/vso-engine')?.from).toBe('/w/homescapes');
    expect(resolveAuth(repos, '/w/homescapes/libs/own/deeper')?.auth).toEqual({ kind: 'account', account: 'github.com:me' });
    expect(resolveAuth(repos, '/w/homescapes/libs/plain')?.auth.kind).toBe('default');
    expect(resolveAuth(repos, '/w/homescapes2')).toBeNull();
    expect(resolveAuth(repos, '/w/other')).toBeNull();
  });

  it('accepts only private keys inside the SSH folder', () => {
    expect(validKeyPath('work_key')).toBe(path.join(root, 'ssh/work_key'));
    expect(validKeyPath(path.join(root, 'ssh/work_key'))).toBe(path.join(root, 'ssh/work_key'));
    for (const bad of ['work_key.pub', '../ssh/../../etc/passwd', '/etc/hosts', 'missing', "it's", '']) expect(validKeyPath(bad)).toBeNull();
    expect(sshAuth(validKeyPath('work_key')!).env.GIT_SSH_COMMAND).toBe(`ssh -i '${path.join(root, 'ssh/work_key')}' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new`);
  });

  it('an account’s token goes to its host only, and never into the command line', () => {
    const a = accountAuth('github.com', 'me', 'tok-123');
    expect(a.config.join(' ')).not.toContain('tok-123');
    const cfg = a.config.flatMap((c) => ['-c', c]);
    const ask = (host: string) => {
      try {
        return git(root, [...cfg, 'credential', 'fill'], a.env, `protocol=https\nhost=${host}\n\n`);
      } catch (e: any) {
        return String(e.stdout ?? '') + String(e.stderr ?? '');
      }
    };
    const own = ask('github.com');
    expect(own).toContain('username=x-access-token');
    expect(own).toContain('password=tok-123');
    expect(ask('evil.example.com')).not.toContain('tok-123');
    expect(TOKEN_HELPER).toContain('$PRONG_GIT_TOKEN');
  });

  it('an account turns SSH addresses of its host into HTTPS for the command', () => {
    const r = path.join(root, 'rewrite');
    execFileSync('git', ['init', '-q', r]);
    git(r, ['remote', 'add', 'origin', 'git@github.com:Playrix/perfect-project.git']);
    git(r, ['remote', 'add', 'other', 'git@gitlab.com:x/y.git']);
    const cfg = accountAuth('github.com', 'me', 't').config.flatMap((c) => ['-c', c]);
    expect(git(r, [...cfg, 'ls-remote', '--get-url', 'origin']).trim()).toBe('https://github.com/Playrix/perfect-project.git');
    expect(git(r, [...cfg, 'ls-remote', '--get-url', 'other']).trim()).toBe('git@gitlab.com:x/y.git');
  });

  it('fetch, and the clone a submodule update makes, run with the repository’s SSH command', async () => {
    const log = path.join(root, 'ssh-calls.log');
    const fake = path.join(root, 'fake-ssh.sh');
    writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${log}'\nexit 1\n`);
    chmodSync(fake, 0o755);
    // a superproject whose submodule lives on an SSH server
    const sup = path.join(root, 'super');
    execFileSync('git', ['init', '-q', '-b', 'main', sup]);
    git(sup, ['config', 'commit.gpgsign', 'false']);
    git(sup, ['remote', 'add', 'origin', 'ssh://git@example.invalid/super.git']);
    writeFileSync(path.join(sup, '.gitmodules'), '[submodule "core"]\n\tpath = libs/core\n\turl = ssh://git@example.invalid/core.git\n');
    git(sup, ['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},libs/core`]);
    git(sup, ['add', '.gitmodules']);
    git(sup, ['commit', '-qm', 'with submodule']);
    Repo.auth = async (dir) => (dir.startsWith(sup) ? { env: { GIT_SSH_COMMAND: `sh '${fake}'` }, config: [], describe: 'test key' } : null);
    const repo = new Repo(sup);
    await expect(repo.fetch('origin')).rejects.toThrow();
    await expect(repo.submoduleUpdate(['libs/core'], false)).rejects.toThrow();
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    expect(calls).toContain("git-upload-pack '/super.git'");
    expect(calls).toContain("git-upload-pack '/core.git'"); // the submodule clone went through the same command
  });

  it('the commands that put files in the working tree (Git LFS may download them) are told apart from the rest', () => {
    for (const yes of [
      ['checkout', 'main'], ['switch', 'dev'], ['rebase', '--continue'], ['merge', 'x'], ['cherry-pick', 'a'], ['revert', '--no-edit', 'a'], ['reset', '-q', '--hard', 'HEAD'],
      ['restore', '--', 'f'], ['restore', '--staged', '--worktree', 'f'], ['stash'], ['stash', 'push', '-m', 'x'], ['stash', 'pop'], ['stash', 'apply', 'stash@{0}'], ['stash', '-u'],
      ['checkout-index', '-f', '-u'], ['read-tree', '-u', '-m', 'HEAD'], ['submodule', 'update', '--init'], ['worktree', 'add', '../x'], ['lfs', 'pull'], ['-c', 'a=b', 'checkout', 'main'],
    ])
      expect(writesWorkTree(yes), yes.join(' ')).toBe(true);
    for (const no of [
      ['status'], ['log', '--all'], ['reset', '-q'], ['reset', '--soft', 'HEAD~1'], ['restore', '--staged', '--', 'f'], ['stash', 'list'], ['stash', 'show', '-p'], ['stash', 'create'],
      ['read-tree', 'abc'], ['submodule', 'sync'], ['worktree', 'list'], ['lfs', 'ls-files'], ['lfs', 'version'], ['commit', '-m', 'checkout'], ['show', 'checkout'],
    ])
      expect(writesWorkTree(no), no.join(' ')).toBe(false);
    expect(fetchesSubmodules(['fetch', '--progress', 'origin'])).toBe(true);
    expect(fetchesSubmodules(['-c', 'a=b', 'pull', '--rebase'])).toBe(true);
    expect(fetchesSubmodules(['-c', 'gc.auto=0', 'fetch', '--no-recurse-submodules', '--all'])).toBe(false);
    expect(fetchesSubmodules(['push', 'origin'])).toBe(false);
    expect(fetchesSubmodules(['ls-remote', 'origin'])).toBe(false);
  });

  it('a checkout, reset --hard and stash run with the repository’s connection (a gone one does not stop them); reads do not ask for it', async () => {
    const dir = path.join(root, 'local');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'a']);
    git(dir, ['branch', 'dev']);
    // the hook git runs after a checkout sees what the command ran with, as git-lfs's smudge filter does
    const seen = path.join(root, 'local-seen.log');
    writeFileSync(path.join(dir, '.git/hooks/post-checkout'), `#!/bin/sh\necho "$PRONG_TEST_MARK $(git config --get prong.test)" >> '${seen}'\n`);
    chmodSync(path.join(dir, '.git/hooks/post-checkout'), 0o755);
    let asked = 0;
    Repo.auth = async () => {
      asked++;
      return { env: { PRONG_TEST_MARK: 'account' }, config: ['prong.test=token'], describe: 'test account' };
    };
    const repo = new Repo(dir);
    await repo.git(['checkout', '-q', 'dev']);
    expect(readFileSync(seen, 'utf8').trim()).toBe('account token');
    writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    await repo.git(['stash', 'push', '-m', 'x']);
    await repo.git(['stash', 'pop']);
    await repo.git(['reset', '-q', '--hard', 'HEAD']);
    expect(asked).toBe(4);
    await repo.git(['status', '--porcelain']);
    await repo.git(['log', '-1']);
    await repo.git(['stash', 'list']);
    expect(asked).toBe(4);
    // a key or an account that is gone: git's defaults, the checkout itself goes on
    Repo.auth = async () => {
      throw new Error('The account chosen for local is not signed in any more');
    };
    await repo.git(['checkout', '-q', 'main']);
    expect(readFileSync(seen, 'utf8').split('\n').slice(-2)[0].trim()).toBe('');
    expect(git(dir, ['branch', '--show-current']).trim()).toBe('main');
    Repo.auth = null;
  });

  it('submodule update: a submodule without its own setting signs in as its parent, one with its own setting with that', async () => {
    // a server reached over "ssh": the fake runs the command locally and notes which connection asked
    const log = path.join(root, 'sub-ssh.log');
    const fake = path.join(root, 'fake-ssh-local.sh');
    writeFileSync(fake, `#!/bin/sh\necho "$1 $3" >> '${log}'\nexec sh -c "$3"\n`);
    chmodSync(fake, 0o755);
    const served = (name: string) => {
      const bare = path.join(root, 'srv', `${name}.git`);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      const seed = path.join(root, 'srv', `${name}-seed`);
      execFileSync('git', ['init', '-q', '-b', 'main', seed]);
      git(seed, ['config', 'commit.gpgsign', 'false']);
      writeFileSync(path.join(seed, `${name}.txt`), `${name}\n`);
      git(seed, ['add', '-A']);
      git(seed, ['commit', '-qm', name]);
      git(seed, ['push', '-q', bare, 'main']);
      return { url: `ssh://git@example.invalid${bare}`, sha: git(seed, ['rev-parse', 'HEAD']).trim() };
    };
    const [own, plain] = [served('own'), served('plain')];
    const sup = path.join(root, 'super-mixed');
    execFileSync('git', ['init', '-q', '-b', 'main', sup]);
    git(sup, ['config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(sup, '.gitmodules'), `[submodule "own"]\n\tpath = libs/own\n\turl = ${own.url}\n[submodule "plain"]\n\tpath = libs/plain\n\turl = ${plain.url}\n`);
    git(sup, ['update-index', '--add', '--cacheinfo', `160000,${own.sha},libs/own`]);
    git(sup, ['update-index', '--add', '--cacheinfo', `160000,${plain.sha},libs/plain`]);
    git(sup, ['add', '.gitmodules']);
    git(sup, ['commit', '-qm', 'two submodules']);
    const ownDir = path.join(sup, 'libs/own');
    // as resolveAuth: the submodule's own setting, else its parent's
    Repo.authOwners = () => [sup, ownDir, path.join(root, 'super-mixed2')];
    Repo.auth = async (dir) => {
      const who = dir === ownDir || dir.startsWith(ownDir + '/') ? 'own-key' : 'parent-account';
      return { env: { GIT_SSH_COMMAND: `sh '${fake}' ${who}`, GIT_SSH_VARIANT: 'simple' }, config: [], describe: who };
    };
    await new Repo(sup).submoduleUpdate(undefined, false);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain(`parent-account git-upload-pack '${path.join(root, 'srv/plain.git')}'`);
    expect(calls).toContain(`own-key git-upload-pack '${path.join(root, 'srv/own.git')}'`);
    expect(calls).not.toContain(`parent-account git-upload-pack '${path.join(root, 'srv/own.git')}'`);
    expect(readFileSync(path.join(sup, 'libs/own/own.txt'), 'utf8')).toBe('own\n');
    expect(readFileSync(path.join(sup, 'libs/plain/plain.txt'), 'utf8')).toBe('plain\n');

    // the parent's fetch brings commits that move both: git fetches the plain one (on demand) with the parent's
    // connection; the one with its own setting is left out of it and fetched apart, with its own
    const superBare = path.join(root, 'srv', 'super.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', superBare]);
    git(sup, ['remote', 'add', 'origin', superBare]);
    git(sup, ['push', '-q', 'origin', 'main']);
    const moved = (name: string) => {
      const seed = path.join(root, 'srv', `${name}-seed`);
      writeFileSync(path.join(seed, `${name}.txt`), `${name} 2\n`);
      git(seed, ['commit', '-qam', `${name} 2`]);
      git(seed, ['push', '-q', path.join(root, 'srv', `${name}.git`), 'main']);
      return git(seed, ['rev-parse', 'HEAD']).trim();
    };
    const [own2, plain2] = [moved('own'), moved('plain')];
    const supSeed = path.join(root, 'srv', 'super-seed');
    execFileSync('git', ['clone', '-q', superBare, supSeed], { stdio: 'pipe' });
    git(supSeed, ['config', 'commit.gpgsign', 'false']);
    git(supSeed, ['update-index', '--cacheinfo', `160000,${own2},libs/own`]);
    git(supSeed, ['update-index', '--cacheinfo', `160000,${plain2},libs/plain`]);
    git(supSeed, ['commit', '-qm', 'both moved']);
    git(supSeed, ['push', '-q', 'origin', 'main']);
    writeFileSync(log, '');
    const lines: string[] = [];
    await new Repo(sup).fetch('origin', true, (l) => lines.push(l));
    const fetched = readFileSync(log, 'utf8');
    expect(fetched).toContain(`parent-account git-upload-pack '${path.join(root, 'srv/plain.git')}'`);
    expect(fetched).toContain(`own-key git-upload-pack '${path.join(root, 'srv/own.git')}'`);
    expect(fetched).not.toContain(`parent-account git-upload-pack '${path.join(root, 'srv/own.git')}'`);
    expect(git(path.join(sup, 'libs/own'), ['cat-file', '-t', own2]).trim()).toBe('commit');
    expect(git(path.join(sup, 'libs/plain'), ['cat-file', '-t', plain2]).trim()).toBe('commit');
    expect(lines).toContain('Fetching submodule libs/own');
    // nothing new: the one apart is not fetched again (as git's on demand)
    writeFileSync(log, '');
    await new Repo(sup).fetch('origin');
    expect(readFileSync(log, 'utf8')).toBe('');
    // its server refuses: the fetch fails, naming it
    git(path.join(sup, 'libs/own'), ['remote', 'set-url', 'origin', 'ssh://git@example.invalid/nowhere.git']);
    git(path.join(sup, 'libs/own'), ['config', 'fetch.recurseSubmodules', 'false']);
    git(sup, ['config', `submodule.own.fetchRecurseSubmodules`, 'true']);
    await expect(new Repo(sup).fetch('origin')).rejects.toThrow(/Errors during submodule fetch:\s+libs\/own:/);
    Repo.auth = null;
    Repo.authOwners = null;
  });
});

describe('repository addresses', () => {
  it('host and owner of SSH, ssh:// and HTTPS addresses; nothing for a local path', () => {
    expect(hostOwner('git@github.com:Playrix/township.git')).toEqual({ host: 'github.com', owner: 'Playrix' });
    expect(hostOwner('ssh://git@GitHub.com:22/Playrix/township.git')).toEqual({ host: 'github.com', owner: 'Playrix' });
    expect(hostOwner('https://github.com/zenkovich/prong.git')).toEqual({ host: 'github.com', owner: 'zenkovich' });
    expect(hostOwner('/Users/me/repos/x.git')).toBeNull();
  });
});
