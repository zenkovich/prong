import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

/**
 * The tests run git with a configuration of their own. The machine's would otherwise decide what the fixtures look
 * like: Git for Windows turns core.autocrlf on in its system config (every file checked out comes back with CRLF),
 * a ~/.gitconfig may leave the default branch "master" or sign every commit. A test that needs a setting sets it
 * (core.autocrlf in undo.test.ts, the LFS filter in lfs.test.ts).
 */
const dir = mkdtempSync(path.join(tmpdir(), 'prong-gitconfig-'));
const file = path.join(dir, 'gitconfig');
writeFileSync(file, '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = file;

afterAll(() => rmSync(dir, { recursive: true, force: true }));
