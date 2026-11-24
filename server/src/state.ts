import type { SavedSession } from './types.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ownClientId } from './github.js';

/** Small JSON documents persisted under ~/.prong (repos, workspaces, settings). */
export const STATE_DIR = () => process.env.PRONG_STATE_DIR ?? path.join(homedir(), '.prong');

export function readJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path.join(STATE_DIR(), name), 'utf8')) as T;
  } catch {
    return fallback;
  }
}
export function writeJson(name: string, value: unknown) {
  mkdirSync(STATE_DIR(), { recursive: true });
  writeFileSync(path.join(STATE_DIR(), name), JSON.stringify(value, null, 2));
}

export interface Workspace {
  id: string;
  name: string;
  /** folder scanned for repositories; optional */
  rootPath?: string;
  scanDepth?: number;
}

export interface Settings {
  editor: string; // app name for `open -a`
  terminal: string;
  diffTool: string;
  pullMode: 'merge' | 'rebase' | 'ff';
  /** after a checkout, pull, merge… the submodules whose recorded commit changed follow it (git submodule update) */
  autoUpdateSubmodules: boolean;
  /** a repository's tab that opens fetches its remotes in the background (at most every few minutes) */
  autoFetch: boolean;
  signCommits: boolean;
  agent: {
    provider: 'anthropic-claude-code' | 'anthropic-api' | 'openai-compatible';
    model: string;
    cliPath: string;
    sourcesPath: string;
    askBeforeApply: boolean;
    autoRollbackOnBuildError: boolean;
    /** no limits: the agent runs any command without asking (tests, builds, installs); off: git and file tools only */
    fullAccess: boolean;
  };
  githubClientId: string;
  /** the language the AI writes in for the user (error explanations): an English language name, or 'auto' (the system's) */
  language: string;
  /** an error that opens its window is explained by the agent at once, in a few words */
  explainErrors: boolean;
  /** author avatars from GitHub / Gravatar (cached on disk) */
  avatars: boolean;
  /** interface preferences the app persists across launches */
  ui: UiSettings;
}

export interface UiSettings {
  theme: string;
  uiScale: number;
  fileView: 'list' | 'tree';
  diffMode: 'unified' | 'split';
  /** an SVG's change shown as a picture or as its text diff */
  svgView: 'image' | 'text';
  sidebarWidth: number;
  submoduleView: 'list' | 'tree';
  /** what the commit button does: commit, or commit and push */
  commitAction: 'commit' | 'commit-push';
  /** heights of the resizable commit box (Changes) and commit description block (history), and whether the
   * description parts are unfolded */
  commitBoxHeight: number;
  commitDescOpen: boolean;
  detailsHeaderHeight: number;
  detailsDescOpen: boolean;
  /** the share of the history's height the commit details take (the splitter under the commit list) */
  detailsRatio: number;
}

export const DEFAULT_UI: UiSettings = { theme: 'amber', uiScale: 1, fileView: 'tree', diffMode: 'unified', svgView: 'image', sidebarWidth: 230, submoduleView: 'tree', commitAction: 'commit', commitBoxHeight: 170, commitDescOpen: true, detailsHeaderHeight: 130, detailsDescOpen: true, detailsRatio: 0.46 };

export const DEFAULT_SETTINGS: Settings = {
  editor: 'Visual Studio Code',
  terminal: 'Terminal',
  diffTool: '',
  pullMode: 'rebase',
  autoUpdateSubmodules: true,
  autoFetch: true,
  signCommits: false,
  agent: { provider: 'anthropic-claude-code', model: '', cliPath: '', sourcesPath: '', askBeforeApply: false, autoRollbackOnBuildError: true, fullAccess: true },
  githubClientId: '',
  language: 'auto',
  explainErrors: true,
  avatars: true,
  ui: DEFAULT_UI,
};

export const loadWorkspaces = () => readJson<Workspace[]>('workspaces.json', [{ id: 'work', name: 'work' }, { id: 'home', name: 'home' }]);
export const saveWorkspaces = (w: Workspace[]) => writeJson('workspaces.json', w);
/** tabs and branch filters across launches (see SavedSession) */
export const loadSession = () => readJson<SavedSession>('session.json', {});
export const saveSession = (s: SavedSession) => writeJson('session.json', s);
export const loadSettings = (): Settings => {
  const stored = readJson<Partial<Settings>>('settings.json', {});
  const agent = { ...DEFAULT_SETTINGS.agent, ...(stored.agent ?? {}) };
  const ui = { ...DEFAULT_UI, ...(stored.ui ?? {}) };
  // when running from the source tree the app sources are the project itself
  if (!agent.sourcesPath && process.env.PRONG_SOURCES_DEFAULT) agent.sourcesPath = process.env.PRONG_SOURCES_DEFAULT;
  // Prong's former GitHub App id saved here is not the user's own: the built-in app replaces it
  return { ...DEFAULT_SETTINGS, ...stored, agent, ui, githubClientId: ownClientId(stored.githubClientId) };
};
export const saveSettings = (s: Settings) => writeJson('settings.json', s);
