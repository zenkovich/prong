import path from 'node:path';

const WIN = process.platform === 'win32';

/**
 * One spelling of a path on Windows: forward slashes, as git prints paths there (C:/work/repo). The interface gets
 * folders from git, from a scan and from what the user typed; with backslashes in some and slashes in others the
 * same repository was two entries, and checks of "is this inside that folder" said no.
 */
export function slashPath(p: string): string {
  return WIN ? p.replace(/\\/g, '/') : p;
}

/** a path for comparing: absolute, native separators, and on Windows (case-insensitive) lower case */
function comparable(p: string): string {
  const r = path.resolve(p);
  return WIN ? r.toLowerCase() : r;
}

/** `p` is inside the folder `root` (or is `root` itself with `orSelf`), whichever separators either uses */
export function isInside(root: string, p: string, orSelf = false): boolean {
  const r = comparable(root);
  const a = comparable(p);
  if (a === r) return orSelf;
  return a.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}
