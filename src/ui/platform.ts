import { Platform } from 'react-native';

/**
 * The system the window runs on, for the words the interface uses: shortcuts (⌘ on a Mac, Ctrl elsewhere), the
 * file manager, where secrets are kept. Behaviour does not depend on it: the keyboard handler already takes Ctrl
 * for ⌘ (primitives.tsx). The strings in the code are written for macOS and are translated when shown.
 */
export type OS = 'mac' | 'windows' | 'linux';

export interface PlatformHints {
  /** `window.__PRONG_DESKTOP__.platform`, set by the desktop shells before the page loads */
  shell?: string;
  /** Platform.OS */
  os?: string;
  /** navigator.userAgentData.platform ("macOS", "Windows", "Linux") */
  uaPlatform?: string;
  /** navigator.platform ("MacIntel", "Win32", "Linux x86_64") */
  platform?: string;
  userAgent?: string;
}

function fromName(s: string): OS | null {
  if (/mac|iphone|ipad|darwin/i.test(s)) return 'mac';
  if (/win/i.test(s)) return 'windows';
  if (/linux|x11|cros|android|bsd/i.test(s)) return 'linux';
  return null;
}

export function detectPlatform(h: PlatformHints): OS {
  if (h.shell === 'macos') return 'mac';
  if (h.shell === 'windows') return 'windows';
  if (h.os && h.os !== 'web') return h.os === 'windows' ? 'windows' : h.os === 'macos' || h.os === 'ios' ? 'mac' : 'linux';
  for (const s of [h.uaPlatform, h.platform, h.userAgent]) {
    const os = s ? fromName(s) : null;
    if (os) return os;
  }
  // nothing to go by (unit tests in node): the wording the code is written in
  return 'mac';
}

function current(): OS {
  if (Platform.OS !== 'web') return detectPlatform({ os: Platform.OS });
  // a page in a browser or a desktop shell; in node (unit tests) there is no window
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'mac';
  const w = window as any;
  const nav = navigator as any;
  return detectPlatform({ shell: w.__PRONG_DESKTOP__?.platform, uaPlatform: nav.userAgentData?.platform, platform: nav.platform, userAgent: nav.userAgent });
}

export const OS_NAME: OS = current();
export const IS_MAC = OS_NAME === 'mac';

const MOD: Record<string, 'Ctrl' | 'Alt' | 'Shift'> = { '⌘': 'Ctrl', '⌃': 'Ctrl', '⌥': 'Alt', '⇧': 'Shift' };
const ORDER = ['Ctrl', 'Alt', 'Shift'] as const;
const KEY: Record<string, string> = { '⏎': 'Enter', '↩': 'Enter', '⌫': 'Backspace', '⌦': 'Delete', '⎋': 'Esc', '⇥': 'Tab' };

/**
 * A shortcut, or a text with shortcuts in it, as this system writes it: unchanged on a Mac; elsewhere
 * '⌘⇧F' → 'Ctrl+Shift+F', '⌘ T' → 'Ctrl+T', '⌃⌥T' → 'Ctrl+Alt+T', '⌘⏎' → 'Ctrl+Enter', '⌘-click' → 'Ctrl-click',
 * 'Undo (⌘Z)' → 'Undo (Ctrl+Z)'.
 */
export function keyLabel(s: string, os: OS = OS_NAME): string {
  if (os === 'mac') return s;
  const c = Array.from(s);
  let out = '';
  let i = 0;
  while (i < c.length) {
    if (!MOD[c[i]]) {
      out += KEY[c[i]] ?? c[i];
      i++;
      continue;
    }
    // a run of modifiers, with spaces between them ('⌘ ⇧ N')
    const mods = new Set<string>();
    let j = i;
    while (j < c.length && (MOD[c[j]] || (c[j] === ' ' && MOD[c[j + 1]]))) {
      if (MOD[c[j]]) mods.add(MOD[c[j]]);
      j++;
    }
    const prefix = ORDER.filter((m) => mods.has(m)).join('+');
    // '⌘-click': the dash stays
    if (c[j] === '-' && /[a-z]/i.test(c[j + 1] ?? '')) {
      out += prefix;
      i = j;
      continue;
    }
    let k = j;
    if (c[k] === ' ' && c[k + 1] !== undefined && c[k + 1] !== ' ') k++;
    if (k >= c.length || c[k] === ' ') {
      out += prefix;
      i = j;
      continue;
    }
    // the key: a word ('Z', 'scroll', 'F7') or one sign ('+', ',', '⏎')
    let end = k + 1;
    if (/[a-z]/i.test(c[k])) while (end < c.length && /[a-z0-9]/i.test(c[end])) end++;
    const key = end === k + 1 ? (KEY[c[k]] ?? c[k]) : c.slice(k, end).join('');
    out += `${prefix}+${key}`;
    i = end;
  }
  return out;
}

export interface Phrases {
  /** the menu item that shows a file in the file manager */
  reveal: string;
  /** the toolbar's More item that opens the repository folder */
  openFolder: string;
  /** the file manager, in a sentence ("delete it in Finder") */
  fileManager: string;
  /** where the engine keeps tokens, in a sentence */
  secretStore: string;
  /** the desktop app by its name ("use Prong.app") */
  app: string;
  /** the desktop app as opposed to a browser ("available in the macOS app") */
  desktopApp: string;
  /** the Open dialog's tip: how the file manager copies a folder's path */
  copyPathTip: string;
}

const TIP = {
  mac: 'Tip: in Finder, ⌥⌘C copies a folder’s path; paste it here.',
  windows: 'Tip: in Explorer, select the folder and press Ctrl+Shift+C (or Shift+right-click → Copy as path); paste it here.',
  linux: 'Tip: copy the folder’s path in the file manager and paste it here.',
};

export function phrases(os: OS = OS_NAME): Phrases {
  if (os === 'windows') return { reveal: 'Show in Explorer', openFolder: 'Open in Explorer', fileManager: 'Explorer', secretStore: 'Windows Credential Manager', app: 'the Prong app', desktopApp: 'the Prong app', copyPathTip: TIP.windows };
  if (os === 'linux') return { reveal: 'Show in folder', openFolder: 'Open folder', fileManager: 'the file manager', secretStore: 'the system keyring', app: 'the Prong app', desktopApp: 'the Prong app', copyPathTip: TIP.linux };
  return { reveal: 'Reveal in Finder', openFolder: 'Open in Finder', fileManager: 'Finder', secretStore: 'the macOS Keychain', app: 'Prong.app', desktopApp: 'the macOS app', copyPathTip: TIP.mac };
}

export const PHRASES: Phrases = phrases();
