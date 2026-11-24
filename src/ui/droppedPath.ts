/**
 * A folder dropped on the window: the browser would otherwise open the dropped file in place of Prong. A drop that
 * names a path (a file:// address, a typed path) opens it as a repository; a folder from Finder or Explorer gives a
 * web page no path (the Windows shell finds it: desktop.ts droppedFilePath), so that says how to open it instead.
 */
export function droppedPath(dt: { getData: (type: string) => string } | null): string | null {
  if (!dt) return null;
  const uri = (dt.getData('text/uri-list') || '').split(/\r?\n/).find((l) => l.startsWith('file://'));
  if (uri) {
    try {
      const u = new URL(uri);
      const p = decodeURIComponent(u.pathname);
      // file:///C:/work/repo is C:/work/repo; file://server/share/repo is a network share, //server/share/repo
      const local = /^\/[A-Za-z]:/.test(p) ? p.slice(1) : u.host ? `//${u.host}${p}` : p;
      return trimEnd(local);
    } catch {
      return null;
    }
  }
  // a typed or pasted path; Explorer's "Copy as path" puts it in quotes
  const text = (dt.getData('text/plain') || '').trim().replace(/^"(.*)"$/, '$1');
  return /^(\/|~\/|[A-Za-z]:[\\/]|\\\\)[^\n]*$/.test(text) ? trimEnd(text) : null;
}

/** Without trailing slashes, except the one of a drive ("C:/"). */
function trimEnd(p: string): string | null {
  const t = p.replace(/[\\/]+$/, '');
  return /^[A-Za-z]:$/.test(t) ? `${t}/` : t || null;
}
