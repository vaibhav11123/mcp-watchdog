/**
 * Lexical path normalization for access-boundary comparison.
 *
 * Purely lexical: no filesystem access, no symlink or realpath resolution, and
 * the result does not depend on the OS the code runs on. Callers that need
 * `/private/tmp` and `/tmp` to compare equal must realpath before calling.
 */

export type PathFlavor = 'posix' | 'win32';

export interface NormalizedAccessPath {
  /** Comparison key: `/`-separated, no trailing slash except at a root; win32 keys are lowercase. */
  readonly key: string;
  readonly flavor: PathFlavor;
}

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;

function resolveSegments(parts: readonly string[]): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out;
}

function fileUriToRaw(uri: string): string | undefined {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'file:') return undefined;
  // An encoded separator would smuggle an extra path segment past the parser.
  if (/%2f|%5c/i.test(url.pathname)) return undefined;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  const host = url.hostname;
  if (host !== '' && host.toLowerCase() !== 'localhost') {
    return `\\\\${host}${pathname.replace(/\//g, '\\')}`;
  }
  if (/^\/[A-Za-z]:(\/|$)/.test(pathname)) {
    const drivePath = pathname.slice(1);
    return drivePath.length === 2 ? `${drivePath}/` : drivePath;
  }
  return pathname;
}

/**
 * Normalize an absolute path or `file:` URI (MCP roots are URIs) to a comparison key.
 *
 * Returns `undefined` for anything that is not an absolute location: empty
 * strings, relative paths, drive-relative `C:foo`, root-relative `\foo`, NUL
 * bytes, non-file URIs, and URIs with encoded separators.
 *
 * - win32 (`C:\`, `C:/`, `\\server\share`, `\\?\` prefixes, `file:///C:/`):
 *   separators unified to `/`, case folded, `..` clamped at the drive or share.
 * - posix (`/…`, `file:///…`): case preserved, `\` kept as a filename character.
 */
export function normalizeAccessPath(input: string): NormalizedAccessPath | undefined {
  if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) return undefined;
  let raw = input;
  if (/^file:/i.test(raw)) {
    const fromUri = fileUriToRaw(raw);
    if (fromUri === undefined) return undefined;
    raw = fromUri;
  }

  if (/^[\\/]{2}[?.][\\/]/.test(raw)) {
    const rest = raw.slice(4);
    raw = /^UNC[\\/]/i.test(rest) ? `\\\\${rest.slice(4)}` : rest;
  }

  if (DRIVE_ABSOLUTE.test(raw)) {
    const drive = raw.slice(0, 2).toLowerCase();
    const segments = resolveSegments(raw.slice(3).split(/[\\/]+/));
    return { flavor: 'win32', key: `${drive}/${segments.join('/')}`.toLowerCase() };
  }

  if (raw.startsWith('\\\\')) {
    const parts = raw.slice(2).split(/[\\/]+/);
    const [server, share, ...rest] = parts;
    if (!server || !share || server === '.' || server === '..' || share === '.' || share === '..') {
      return undefined;
    }
    const segments = resolveSegments(rest);
    const key = [`//${server}/${share}`, ...segments].join('/');
    return { flavor: 'win32', key: key.toLowerCase() };
  }

  if (raw.startsWith('/')) {
    const segments = resolveSegments(raw.split('/'));
    return { flavor: 'posix', key: `/${segments.join('/')}` };
  }

  return undefined;
}

/** True when `child` is `parent` or lies inside it. Different flavors never contain each other. */
export function isWithin(child: NormalizedAccessPath, parent: NormalizedAccessPath): boolean {
  if (child.flavor !== parent.flavor) return false;
  if (child.key === parent.key) return true;
  const prefix = parent.key.endsWith('/') ? parent.key : `${parent.key}/`;
  return child.key.startsWith(prefix);
}

/** True when the two directory trees share any location (one contains the other). */
export function overlaps(a: NormalizedAccessPath, b: NormalizedAccessPath): boolean {
  return isWithin(a, b) || isWithin(b, a);
}

/** True when `path` lies inside at least one directory of `set`. */
export function coveredBy(
  set: readonly NormalizedAccessPath[],
  path: NormalizedAccessPath,
): boolean {
  return set.some((dir) => isWithin(path, dir));
}

export type PathSetResult =
  | { ok: true; paths: NormalizedAccessPath[] }
  | { ok: false; unparseable: string[] };

/** Normalize and de-duplicate a list of paths; fails if any entry is not an absolute location. */
export function normalizePathSet(inputs: readonly string[]): PathSetResult {
  const unparseable: string[] = [];
  const byKey = new Map<string, NormalizedAccessPath>();
  for (const input of inputs) {
    const normalized = normalizeAccessPath(input);
    if (normalized === undefined) unparseable.push(input);
    else byKey.set(`${normalized.flavor}:${normalized.key}`, normalized);
  }
  if (unparseable.length > 0) return { ok: false, unparseable };
  const paths = [...byKey.values()].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return { ok: true, paths };
}

/** True when every path shares one flavor (vacuously true for zero paths). */
export function singleFlavor(paths: readonly NormalizedAccessPath[]): boolean {
  return paths.every((p) => p.flavor === paths[0].flavor);
}
