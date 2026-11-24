import { describe, expect, it } from 'vitest';
import { detectPlatform, keyLabel, phrases } from './platform';

describe('detectPlatform: what the window runs on', () => {
  it('trusts the desktop shell first', () => {
    expect(detectPlatform({ shell: 'windows', platform: 'MacIntel' })).toBe('windows');
    expect(detectPlatform({ shell: 'macos', platform: 'Win32' })).toBe('mac');
  });
  it('a native build knows its platform', () => {
    expect(detectPlatform({ os: 'windows' })).toBe('windows');
    expect(detectPlatform({ os: 'macos' })).toBe('mac');
    expect(detectPlatform({ os: 'android' })).toBe('linux');
  });
  it('a browser: userAgentData, then navigator.platform, then the user agent', () => {
    expect(detectPlatform({ os: 'web', uaPlatform: 'Windows', platform: 'MacIntel' })).toBe('windows');
    expect(detectPlatform({ os: 'web', platform: 'Win32' })).toBe('windows');
    expect(detectPlatform({ os: 'web', platform: 'MacIntel' })).toBe('mac');
    expect(detectPlatform({ os: 'web', platform: 'Linux x86_64' })).toBe('linux');
    expect(detectPlatform({ os: 'web', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36 Edg/130' })).toBe('windows');
    expect(detectPlatform({ os: 'web', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' })).toBe('mac');
  });
  it('with nothing to go by, the wording the code is written in', () => {
    expect(detectPlatform({})).toBe('mac');
  });
});

describe('keyLabel: shortcuts as the system writes them', () => {
  it('leaves them alone on a Mac', () => {
    for (const s of ['⌘⇧F', '⌘ T', '⌃⌥T', 'Undo (⌘Z)', '⌘-click adds']) expect(keyLabel(s, 'mac')).toBe(s);
  });
  it('spells modifiers out elsewhere, in the order Ctrl, Alt, Shift', () => {
    expect(keyLabel('⌘⇧F', 'windows')).toBe('Ctrl+Shift+F');
    expect(keyLabel('⌘ ⇧ N', 'windows')).toBe('Ctrl+Shift+N');
    expect(keyLabel('⌘ T', 'windows')).toBe('Ctrl+T');
    expect(keyLabel('⌃⌥T', 'windows')).toBe('Ctrl+Alt+T');
    expect(keyLabel('⌃ ⌥ T', 'linux')).toBe('Ctrl+Alt+T');
    expect(keyLabel('⇧⌘C', 'windows')).toBe('Ctrl+Shift+C');
    expect(keyLabel('⌃⌘Q', 'windows')).toBe('Ctrl+Q');
  });
  it('names the keys drawn as signs', () => {
    expect(keyLabel('⌘⏎', 'windows')).toBe('Ctrl+Enter');
    expect(keyLabel('⌘ ⏎', 'windows')).toBe('Ctrl+Enter');
    expect(keyLabel('⌘⌫', 'windows')).toBe('Ctrl+Backspace');
    expect(keyLabel('⌘,', 'windows')).toBe('Ctrl+,');
    expect(keyLabel('⌘/', 'windows')).toBe('Ctrl+/');
    expect(keyLabel('⌘1', 'windows')).toBe('Ctrl+1');
    expect(keyLabel('⌘−', 'windows')).toBe('Ctrl+−');
  });
  it('works inside a sentence', () => {
    expect(keyLabel('Undo Stage a.txt (⌘Z)', 'windows')).toBe('Undo Stage a.txt (Ctrl+Z)');
    expect(keyLabel('Open it from where it is now (Open…, ⌘O), or take it off the list.', 'windows')).toBe('Open it from where it is now (Open…, Ctrl+O), or take it off the list.');
    expect(keyLabel('⌘-click adds or removes · Shift-click selects a run', 'windows')).toBe('Ctrl-click adds or removes · Shift-click selects a run');
    expect(keyLabel('pinch or ⌘ scroll to zoom', 'windows')).toBe('pinch or Ctrl+scroll to zoom');
    expect(keyLabel('Interface scale · 100%  (⌘+ / ⌘− / ⌘0)', 'windows')).toBe('Interface scale · 100%  (Ctrl++ / Ctrl+− / Ctrl+0)');
    expect(keyLabel('⌘ + / − / 0', 'windows')).toBe('Ctrl++ / − / 0');
    expect(keyLabel('as ⌃C in a terminal', 'windows')).toBe('as Ctrl+C in a terminal');
    expect(keyLabel('F7 / F8', 'windows')).toBe('F7 / F8');
    expect(keyLabel('↑ / ↓', 'windows')).toBe('↑ / ↓');
  });
});

describe('phrases: the file manager and the secret store by name', () => {
  it('keeps the macOS words on a Mac', () => {
    expect(phrases('mac')).toMatchObject({ reveal: 'Reveal in Finder', openFolder: 'Open in Finder', secretStore: 'the macOS Keychain', app: 'Prong.app' });
  });
  it('names Explorer and Credential Manager on Windows', () => {
    expect(phrases('windows')).toMatchObject({ reveal: 'Show in Explorer', openFolder: 'Open in Explorer', fileManager: 'Explorer', secretStore: 'Windows Credential Manager', app: 'the Prong app' });
  });
});
