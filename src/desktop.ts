/**
 * Bridge to the desktop shells: macOS (macos/Sources/main.swift, WKWebView) and Windows (windows/Launcher.cs,
 * WebView2). Present only when the UI runs inside one: `window.__PRONG_DESKTOP__` is injected before the page
 * loads, requests go to `window.webkit.messageHandlers.prong` (macOS) or `window.chrome.webview` (Windows), and
 * replies come back via `__prongReply`.
 */

declare const window: any;

export interface DesktopInfo {
  version: string;
  platform: 'macos' | 'windows';
  /** the tab bar is the window's title bar (the Windows shell): the page draws minimize, maximize and close */
  titleBar?: 'custom';
}

export function desktop(): DesktopInfo | null {
  try {
    return typeof window !== 'undefined' && window.__PRONG_DESKTOP__ ? (window.__PRONG_DESKTOP__ as DesktopInfo) : null;
  } catch {
    return null;
  }
}

let seq = 0;
const pending = new Map<number, (v: unknown) => void>();

/** `objects`: files that go along (WebView2 hands the shell their paths, which the page itself never sees) */
function call<T>(cmd: string, args: Record<string, unknown> = {}, objects?: ArrayLike<unknown>): Promise<T | null> {
  const bridge = typeof window !== 'undefined' ? (window.webkit?.messageHandlers?.prong ?? (window.__PRONG_DESKTOP__ ? window.chrome?.webview : null)) : null;
  if (!bridge) return Promise.resolve(null);
  if (!window.__prongReply) {
    window.__prongReply = (id: number, result: unknown) => {
      const cb = pending.get(id);
      pending.delete(id);
      cb?.(result);
    };
  }
  const id = ++seq;
  return new Promise<T | null>((resolve) => {
    pending.set(id, (v) => resolve((v as T) ?? null));
    if (objects && bridge.postMessageWithAdditionalObjects) bridge.postMessageWithAdditionalObjects({ id, cmd, ...args }, objects);
    else bridge.postMessage({ id, cmd, ...args });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve(null);
      }
    }, 120000);
  });
}

export const pickFolder = (message: string, prompt = 'Choose') => call<string>('pickFolder', { message, prompt });
export const revealInFinder = (path: string) => call<boolean>('reveal', { path });
export const openInTerminal = (path: string) => call<boolean>('openTerminal', { path });
export const openExternal = (url: string) => call<boolean>('openExternal', { url });
export const setWindowTitle = (title: string) => call<boolean>('setTitle', { title });
/** The tab bar is the window's title bar (Windows): it moves the window and holds the window's buttons. */
export const customTitleBar = () => desktop()?.titleBar === 'custom';
/** Minimize, maximize (or restore), close, the window menu; each answers whether the window is maximized now. */
export const windowAction = (action: 'minimize' | 'maximize' | 'close' | 'menu' | 'state') => call<boolean>('window', { action });
/** The tab bar's colour for the window's frame and the resize strip above the bar. */
export const setChromeColor = (color: string) => call<boolean>('chrome', { color });
/** Called when the window is maximized or restored (the Windows shell's `prong-window` event); returns the unsubscribe. */
export function onWindowState(cb: (maximized: boolean) => void): () => void {
  if (typeof window === 'undefined' || !window.addEventListener) return () => {};
  const on = (e: any) => cb(!!e?.detail?.maximized);
  window.addEventListener('prong-window', on);
  return () => window.removeEventListener('prong-window', on);
}
/** Where a file or folder dropped on the window is: only the Windows shell can tell (null elsewhere). */
export const droppedFilePath = (files: ArrayLike<unknown>) => (desktop()?.platform === 'windows' && files.length ? call<string>('droppedPath', {}, files) : Promise.resolve(null));
