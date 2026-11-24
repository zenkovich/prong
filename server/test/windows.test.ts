import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findExecutable, launcher, posixShell, run, toolEnv } from '../src/system.js';
import { openWith, resolveProgram, shellStart, winQuote } from '../src/windows.js';

// what the Windows services start; the Credential Manager is left alone (a test never touches the user's secrets)
const dir = mkdtempSync(path.join(tmpdir(), 'prong-win-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** a Node script that writes the arguments it got to argv.json */
const ECHO = "require('fs').writeFileSync(require('path').join(process.cwd(), 'argv.json'), JSON.stringify(process.argv.slice(1)))";
const tricky = ['two words', 'say "hi"', 'C:\\a folder\\', 'a&b|c^d%PATH%', 'ü ✓'];

describe.runIf(process.platform === 'win32')('Windows services', () => {
  it('quotes arguments the way programs read them back', () => {
    expect(winQuote('plain')).toBe('plain');
    expect(winQuote('')).toBe('""');
    expect(winQuote('C:\\a b\\')).toBe('"C:\\a b\\\\"');
    expect(winQuote('say "hi"')).toBe('"say \\"hi\\""');
  });

  it('a program started the way Explorer does gets its arguments and folder exactly', async () => {
    await shellStart(process.execPath, ['-e', ECHO, ...tricky], dir, { hidden: true, wait: true });
    expect(JSON.parse(readFileSync(path.join(dir, 'argv.json'), 'utf8'))).toEqual(tricky);
  });

  it('a shell script runs in the sh of Git for Windows with its arguments intact', async () => {
    expect(posixShell()).toMatch(/sh\.exe$/i);
    const script = path.join(dir, 'args.sh');
    writeFileSync(script, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
    const r = await run(script, ['two words', 'a&b']);
    expect(r.stdout).toBe('[two words][a&b]');
  });

  it("npm's .cmd for a Node tool runs the script with Node: a prompt with line breaks and quotes survives", async () => {
    // the shim npm writes for `npm i -g <tool>` (cmd-shim), next to the script it starts
    mkdirSync(path.join(dir, 'node_modules', 'tool'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules', 'tool', 'cli.js'), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const shim = path.join(dir, 'tool.cmd');
    writeFileSync(shim, '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n');
    const how = launcher(shim, ['-p', 'line one\nline "two" & three']);
    expect(how.verbatim).toBeFalsy();
    const r = await run(shim, ['-p', 'line one\nline "two" & three']);
    expect(JSON.parse(r.stdout)).toEqual(['-p', 'line one\nline "two" & three']);
  });

  it('any other .cmd goes through cmd.exe with its special characters escaped', async () => {
    const bat = path.join(dir, 'echo args.cmd');
    // %1 keeps the quotes the argument came in: a bare & in an echo line would start a second command
    writeFileSync(bat, '@echo off\r\necho %1 %2\r\n');
    const r = await run(bat, ['two words', 'a&b']);
    expect(r.stdout.trim()).toBe('"two words" "a&b"');
    expect(() => launcher(bat, ['line\nbreak'])).toThrow(/line break/);
  });

  it('finds programs by PATHEXT and keeps one PATH variable', () => {
    expect(findExecutable('git')).toMatch(/git\.exe$/);
    expect(findExecutable('cmd')).toMatch(/cmd\.exe$/i);
    expect(findExecutable('surely-not-a-program-prong')).toBeNull();
    const keys = Object.keys(toolEnv({ Path: 'C:\\extra' })).filter((k) => k.toUpperCase() === 'PATH');
    expect(keys).toEqual(['PATH']);
    expect(toolEnv({ Path: 'C:\\extra' }).PATH).toContain('C:\\extra');
  });

  it('names a program by what Preferences hold: a known editor, a command or a path', () => {
    expect(resolveProgram('notepad')).toMatch(/notepad\.exe$/i);
    expect(resolveProgram(process.execPath)).toBe(process.execPath);
    expect(resolveProgram('C:\\no\\such\\editor.exe')).toBeNull();
    expect(resolveProgram('')).toBeNull();
  });

  it('Open does not start a program or a script from a repository', async () => {
    for (const f of ['setup.exe', 'build.bat', 'run.cmd', 'x.ps1', 'a.vbs', 'b.js', 'c.lnk'])
      await expect(openWith('', path.join(dir, f))).rejects.toThrow(/does not start those/);
  });
});

