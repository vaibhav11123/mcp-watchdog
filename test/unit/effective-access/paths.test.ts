import { describe, expect, it } from 'vitest';
import {
  isWithin,
  normalizeAccessPath,
  overlaps,
  type NormalizedAccessPath,
} from '../../../packages/reliability-bench/src/effectiveAccess';

function n(input: string): NormalizedAccessPath {
  const out = normalizeAccessPath(input);
  if (out === undefined) throw new Error(`expected ${JSON.stringify(input)} to normalize`);
  return out;
}

describe('normalizeAccessPath: posix', () => {
  it.each([
    ['/tmp//a/./b/', '/tmp/a/b'],
    ['/tmp/a/../b', '/tmp/b'],
    ['/', '/'],
    ['/../..', '/'],
    ['/Tmp/A', '/Tmp/A'],
    ['/a\\b', '/a\\b'],
    ['file:///tmp/a%20b', '/tmp/a b'],
    ['file://localhost/tmp/x/', '/tmp/x'],
    ['FILE:///tmp/x', '/tmp/x'],
  ])('%j -> %j', (input, key) => {
    expect(normalizeAccessPath(input)).toEqual({ flavor: 'posix', key });
  });

  it('is case-sensitive', () => {
    expect(n('/w/B').key).not.toBe(n('/w/b').key);
  });
});

describe('normalizeAccessPath: Windows', () => {
  it.each([
    ['C:\\Users\\Dev\\Work\\', 'c:/users/dev/work'],
    ['c:/users/dev/work', 'c:/users/dev/work'],
    ['C:/Users\\Dev/./Work', 'c:/users/dev/work'],
    ['C:\\Users\\Dev\\..\\Shared', 'c:/users/shared'],
    ['C:\\..\\..\\x', 'c:/x'],
    ['C:\\', 'c:/'],
    ['C:/', 'c:/'],
    ['\\\\Server\\Share\\Dir\\', '//server/share/dir'],
    ['\\\\server\\share\\..\\..\\x', '//server/share/x'],
    ['\\\\?\\C:\\Long\\Path', 'c:/long/path'],
    ['\\\\?\\UNC\\server\\share\\d', '//server/share/d'],
    ['file:///C:/Users/Dev/My%20Work', 'c:/users/dev/my work'],
    ['file:///c:', 'c:/'],
    ['file:///C:/Work/B/', 'c:/work/b'],
    ['file://server/share/dir', '//server/share/dir'],
  ])('%j -> %j', (input, key) => {
    expect(normalizeAccessPath(input)).toEqual({ flavor: 'win32', key });
  });

  it('folds case and separators so one directory has one key', () => {
    const keys = new Set(
      ['C:\\Work\\B', 'c:/work/b', 'C:/WORK/B/', 'file:///c:/Work/b', '\\\\?\\C:\\Work\\B'].map(
        (p) => n(p).key,
      ),
    );
    expect([...keys]).toEqual(['c:/work/b']);
  });
});

describe('normalizeAccessPath: rejects non-absolute or ambiguous input', () => {
  it.each([
    [''],
    ['relative/dir'],
    ['./a'],
    ['..'],
    ['C:foo'],
    ['\\foo'],
    ['http://example.invalid/tmp'],
    ['file:///tmp/a%2Fb'],
    ['file:///C:/a%5Cb'],
    ['file:///tmp/%E0%A4%A'],
    ['/tmp/\0x'],
    ['\\\\server'],
    ['\\\\server\\..\\x'],
    ['\\\\.\\pipe\\x'],
  ])('%j -> undefined', (input) => {
    expect(normalizeAccessPath(input)).toBeUndefined();
  });
});

describe('isWithin / overlaps', () => {
  it('treats a directory as within itself and its ancestors', () => {
    expect(isWithin(n('/w/b'), n('/w/b'))).toBe(true);
    expect(isWithin(n('/w/b/x'), n('/w'))).toBe(true);
    expect(isWithin(n('/w'), n('/w/b'))).toBe(false);
  });

  it('does not confuse a sibling sharing a name prefix', () => {
    expect(isWithin(n('/w/bc'), n('/w/b'))).toBe(false);
    expect(isWithin(n('C:\\Work\\bc'), n('C:\\Work\\b'))).toBe(false);
    expect(overlaps(n('/w/bc'), n('/w/b'))).toBe(false);
  });

  it('handles roots', () => {
    expect(isWithin(n('/x'), n('/'))).toBe(true);
    expect(isWithin(n('C:\\x'), n('C:\\'))).toBe(true);
    expect(isWithin(n('D:\\x'), n('C:\\'))).toBe(false);
    expect(isWithin(n('\\\\srv\\share\\d'), n('\\\\SRV\\Share'))).toBe(true);
  });

  it('compares Windows paths case-insensitively', () => {
    expect(isWithin(n('c:/users/a/notes.txt'), n('C:\\Users\\A'))).toBe(true);
  });

  it('never relates different flavors', () => {
    expect(isWithin(n('/x'), n('C:\\'))).toBe(false);
    expect(overlaps(n('/c/x'), n('C:\\x'))).toBe(false);
  });
});
