# Prong

![Prong with the commit graph of expressjs/express; the agent bar at the top holds a request to change Prong itself](docs/screenshot.png)

Prong is a desktop git client in the spirit of [Fork](https://git-fork.com) that you customize by asking. It is an experiment in software that an agent changes from inside: the agent built into Prong edits Prong's own source code while the app is running.

You type what you want into the agent bar: "put the Author column after Date", "collapse Tags in the sidebar by default", "add a button that pushes to every remote". The agent changes the sources, Prong rebuilds its interface and the window reloads with the change. Every change is saved as a version that you can revert, re-apply or reset to the factory build. Over time the client becomes the one you would have written for yourself.

The same agent also does git work in the open repository: "squash my last three commits", "why was my push rejected?".

Prong is an experiment. It runs on macOS and Windows, you build the app yourself (on macOS it is signed ad hoc), and the agent is [Claude Code](https://claude.com/claude-code) on your machine.

## What it does

- **History.** A commit graph drawn as one layer; branch labels are badges in the colour of their line. Merges fold and unfold. You can filter branches (all, current or selected; a local branch comes with its branch on origin) and search by message, author or SHA. Each commit has a menu: checkout, branch, tag, cherry-pick, revert, reset, rebase and interactive rebase.
- **Changes.**
  - Tree or list view.
  - Stage and unstage a file, a hunk or single lines; discard, also thousands of files at once and the changes inside a submodule, with Undo.
  - Resolve conflicts as in Fork, in the file's own view: take a side of the whole file, or go through the file conflict by conflict, ticking ours, theirs or both. Abort of a merge or rebase puts everything back as it was before it started.
  - Commit, amend, or commit and push.
  - Submodules whose own files changed are listed, as in Fork.
- **Diffs.**
  - Unified or split, with syntax highlighting; inside a changed line the words that changed are marked.
  - Images before and after; audio and video players.
  - SVGs as a picture (sharp at any zoom, coordinates in viewBox units) or as a text diff, one click apart.
  - Binary files, renames and submodule pointers.
  - Git LFS files show as the files they point to; an object not on your machine is downloaded for the preview.
- **Everyday git.**
  - Fetch, pull and push with progress; any running command can be stopped.
  - The main branch, local and on origin, at the top of the sidebar.
  - Pull, push and sync buttons on a branch row. Sync stashes your changes, pulls, pushes and puts the changes back. A branch you are not on is fast-forwarded without checking it out.
  - Stashes, branches, tags, remotes.
  - A double click on a branch opens Checkout: which branch, stash or keep local changes, and merge or rebase when its local branch is behind the remote one.
  - Submodules: update, sync, open.
  - Blame, file history, undo.
  - Git LFS files left as pointers (cloned without LFS, or left out by `.lfsconfig`) are restored by folder.
- **Accounts.**
  - GitHub sign-in in the browser (Prong’s own OAuth app, like Fork: reaches every repository you can) or a token; clone from your repository list.
  - SSH keys: generate, add to ssh-agent, upload to GitHub.
  - A connection (SSH key or account) per repository.
  - Secrets are kept in the macOS Keychain or the Windows Credential Manager.
- **Workspaces.** Separate sets of repositories (for example `@work` and `@home`), each with its own tabs, filled by scanning a root folder.
- **Agent.**
  - ⌘J opens the agent bar. The full panel has a Markdown chat, the version log and the settings.
  - Paste or drop a screenshot or a file on the chat to attach it: the agent sees images and PDFs.
  - An error window explains the error at once in a few plain words, in the language picked in Preferences (a fast model that only looks). **Ask AI** sends the error and git's output to the agent to fix it.
- **Look.**
  - A monospace terminal style in five colour schemes, light and dark.
  - Interface scale from 80 to 150 %.
  - A command palette (⌘K) and keyboard shortcuts (⌘/).

Prong stays fast on large repositories. It was profiled on a repository with 480 thousand commits, 20 submodules and a 50 GB `.git`. That repository opens in about a second, and `git status` takes 0.25 s instead of 18 s. See [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

## How it works inside

```
Prong.app ── Swift shell (AppKit + WKWebView); on Windows Prong.exe (WinForms + WebView2)
 │
 ├─ window ──────── the interface: Expo / React Native, rendered with react-native-web
 │                    │  HTTP + server-sent events on 127.0.0.1
 ├─ child process ── the engine: Node + TypeScript
 │                    ├─ runs the system git and parses its porcelain output
 │                    ├─ one action queue per repository, caches for big histories
 │                    ├─ serves the interface build: the factory one or the agent's latest
 │                    └─ runs the agent: the Claude Code CLI
 └─ bridge ──────── native services: folder picker, Reveal in Finder, Open in Terminal
```

**The interface** (`App.tsx`, `src/`) uses Expo SDK 58, React Native 0.88 and TypeScript. It draws in the window through react-native-web, and the graph and icons through react-native-svg; there is no UI kit.
- State lives in one store on `useSyncExternalStore` (`src/state/store.ts`).
- `src/state/live.ts` turns each action into a call to the engine, then reads the repository again.
- The engine's API is described in `src/git/GitClient.ts`.

**The engine** (`server/`) runs the system `git` in a non-interactive environment and parses what it prints (`server/src/git/{run,parse,repo}.ts`). It answers over HTTP and streams the progress of long operations (`server/src/api.ts`).
- Changes to a repository go through its queue one at a time and wait until other git processes release their locks. Reads run in parallel.
- On large repositories the engine:
  - turns on git's fsmonitor and untracked cache;
  - caches the log, keyed by the state of the refs;
  - reads submodules side by side.

**The shell** (`macos/`) is a small Swift app that shows the web build in a WKWebView.
- It starts the engine on a free port from 8790, using a portable Node inside the bundle.
- It waits for `/api/health`, then loads the interface that the engine serves.
- Native services go through `window.webkit.messageHandlers.prong` (`src/desktop.ts`).

**The Windows shell** (`windows/`) is `Prong.exe`, a WinForms window with WebView2 (the Edge engine that Windows 11 ships), written in C# and compiled with the C# compiler of .NET Framework 4, which every Windows has.
- It starts the engine the same way and keeps it in a job object, so the engine ends with the window even when Prong.exe is killed.
- The page gets every key (Ctrl+W, Ctrl+T, Ctrl+N are Prong's, not the browser's); links open in the default browser.
- Native services go through `window.chrome.webview`: the folder picker, Explorer, the path of a folder dropped on the window.
- The engine's Windows services (`server/src/windows.ts`) open files and terminals, show files in Explorer and keep secrets in the Credential Manager through Windows PowerShell.

### How the agent changes Prong

1. **A request and a target.** The agent bar sends a request to the open repository (`repo`), to Prong itself (`app`), or picks one by the request's words (`auto`). If the agent decides a request belongs to the other target, it replies `PRONG_TARGET: app` (or `repo`), and Prong runs the request there.
2. **The run.** The engine starts `claude -p` in the folder of Prong's sources (`server/src/agent.ts`).
   - The system prompt maps the code: where the toolbar, sidebar, store and theme are.
   - The allowed tools are reading, editing and searching files, `git`, `npx tsc` and `npm test`.
   - Repository requests run in the repository's folder, with git and read-only tools only.
   - The steps appear in the agent bar as they happen: "Reading store.ts", "Type-checking".
3. **A version** (`server/src/appsources.ts`).
   - Before the run, the engine notes which source files already differ.
   - After the run, the files the agent changed become one commit, `agent: <request>`. Edits you had in progress stay out of it.
   - In a clone of this repository, the commit goes into the clone.
   - If the sources folder is not a git repository of its own (for example, it sits inside a larger checkout), Prong keeps a shadow repository in `~/.prong/app-sources/<hash>.git` with the folder as its work tree. No `.git` is added to the folder.
4. **A new interface.**
   - The engine runs `expo export` on the sources into `~/.prong/ui/builds/<stamp>`.
   - It points `~/.prong/ui/current` at the new build and serves it instead of the factory build.
   - It sends `ui-updated`, and every window reloads with its tabs, chat and notices kept.
5. **A new app, when the engine or the window changed.**
   - If a version touches `server/` or `macos/`, the interface build is not enough: the engine runs `macos/build.sh`, which swaps the bundle only at its end, so the running app keeps working.
   - Then Prong restarts into the new build. The chat goes over to the new instance, and the next request continues the same Claude session.
   - **Rebuild and restart** in Settings → Agent does the same by hand.
6. **Safety.**
   - A build that fails is never served. With the setting on, its change is rolled back.
   - **Revert** and **Re-apply** run `git revert` on one version.
   - **Roll back here** and **Reset to factory** revert every later version. The log is kept, so any version can be applied again.
   - Without an agent build, the app serves the build it shipped with.

Prong is a git client, so you can open its sources folder in Prong itself: the agent's versions are ordinary commits with ordinary diffs.

## Run it

```bash
npm install && (cd server && npm install)
npm run server        # the engine on http://127.0.0.1:8790 (needs git)
npm run web           # the interface on http://localhost:8081
```

The macOS app:

```bash
macos/fetch-node.sh   # once: a portable Node 22 in macos/vendor
macos/build.sh --run  # builds macos/build/Prong.app and opens it
```

The Windows app (Git for Windows and the WebView2 Runtime, which Windows 11 has, are all it needs):

```powershell
powershell -ExecutionPolicy Bypass -File windows\fetch-node.ps1      # once: a portable Node 22 in windows\vendor
powershell -ExecutionPolicy Bypass -File windows\fetch-webview2.ps1  # once: the WebView2 SDK from NuGet
powershell -ExecutionPolicy Bypass -File windows\build.ps1 -Run      # builds windows\build\Prong\Prong.exe and opens it
```

`windows\build\Prong` is self-contained: copy the folder anywhere and start `Prong.exe`. A checkout on Windows wants symbolic links (`server/src/types.ts` is one): turn on Developer Mode and `git config core.symlinks true` before cloning, or run that in a clone and check the file out again.

Setting up the agent:
1. Install Claude Code and sign in; `claude --version` must work. When it is missing or signed out, **set up agent** in the tab bar does both: it runs the official installer, then `claude auth login`, each in a terminal window, and ticks the steps off as Prong finds Claude Code.
2. Point Prong at its sources in **Agent → Settings → Sources folder**. An engine started from a checkout with `npm run server` uses that checkout by default.
3. Run `npm install` in that folder: the engine builds the interface with the folder's own Expo.

Claude Code is the only provider that works so far. The other choices in the settings are placeholders.

## Tests

```bash
npm test              # app unit tests (vitest)
npm run server:test   # engine tests on real temporary repositories
npm run e2e           # headless Chromium against a real engine, all suites
npm run test:affected # only what a change touches
```

The end-to-end suites start their own engine with a temporary state folder and their own fixture repositories, so `~/.prong` and your repositories are never touched. In these tests the agent is a stand-in script, `tools/fake-claude.sh`: no network and no cost.

## More

These documents are in Russian:

- [docs/DESIGN.md](docs/DESIGN.md): the functional design and a log of the decisions behind it.
- [docs/TEST-PLAN.md](docs/TEST-PLAN.md): the test cases.
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md): profiling on a large repository.
- [docs/DESIGN-STYLES.md](docs/DESIGN-STYLES.md): the ten visual directions that were considered; the mock-ups are in [docs/design-styles.html](docs/design-styles.html).
- [docs/DEVELOPMENT.ru.md](docs/DEVELOPMENT.ru.md): the previous README, covering setup, project structure, screenshot scripts and test commands.

File and folder icons come from [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) (MIT; the license is in `public/file-icons/LICENSE.txt`).
