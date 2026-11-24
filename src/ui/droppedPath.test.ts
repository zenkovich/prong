import { describe, expect, it } from 'vitest';
import { droppedPath } from './droppedPath';

const dt = (data: Record<string, string>) => ({ getData: (t: string) => data[t] ?? '' });

describe('droppedPath: what a drop on the window opens', () => {
  it('a file:// address (Finder in a browser that gives one), decoded, without a trailing slash', () => {
    expect(droppedPath(dt({ 'text/uri-list': 'file:///Users/me/work/my%20repo/\r\n' }))).toBe('/Users/me/work/my repo');
    expect(droppedPath(dt({ 'text/uri-list': '# comment\nfile:///tmp/x' }))).toBe('/tmp/x');
  });
  it('a typed or pasted path', () => {
    expect(droppedPath(dt({ 'text/plain': '  ~/work/homescapes/ ' }))).toBe('~/work/homescapes');
    expect(droppedPath(dt({ 'text/plain': '/var/repos/alpha' }))).toBe('/var/repos/alpha');
  });
  it('Windows: a drive letter or a network share, typed, quoted by "Copy as path" or as a file:// address', () => {
    expect(droppedPath(dt({ 'text/uri-list': 'file:///C:/work/my%20repo/' }))).toBe('C:/work/my repo');
    expect(droppedPath(dt({ 'text/uri-list': 'file://server/share/repo' }))).toBe('//server/share/repo');
    expect(droppedPath(dt({ 'text/plain': 'C:\\work\\repo\\' }))).toBe('C:\\work\\repo');
    expect(droppedPath(dt({ 'text/plain': '"C:\\Users\\me\\my repo"' }))).toBe('C:\\Users\\me\\my repo');
    expect(droppedPath(dt({ 'text/plain': 'D:/' }))).toBe('D:/');
    expect(droppedPath(dt({ 'text/plain': '\\\\server\\share\\repo' }))).toBe('\\\\server\\share\\repo');
  });
  it('nothing for a web link, plain words or a folder without a path', () => {
    expect(droppedPath(dt({ 'text/uri-list': 'https://github.com/x/y' }))).toBeNull();
    expect(droppedPath(dt({ 'text/plain': 'hello world' }))).toBeNull();
    expect(droppedPath(dt({}))).toBeNull();
    expect(droppedPath(null)).toBeNull();
  });
});
