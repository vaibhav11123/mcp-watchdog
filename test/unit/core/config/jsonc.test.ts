import { describe, expect, it } from 'vitest';
import { parseJsonc, stripJsonc } from '../../../../packages/core/src/config';

describe('parseJsonc', () => {
  it('reads plain JSON', () => {
    expect(parseJsonc('{"a": 1, "b": [true, null]}')).toEqual({
      ok: true,
      value: { a: 1, b: [true, null] },
    });
  });

  it('ignores line and block comments, including at the end of the file', () => {
    const text = `// header
{
  /* block
     comment */
  "servers": { // trailing
    "a": { "command": "node" } /* inline */
  }
}
// tail without newline`;
    expect(parseJsonc(text)).toEqual({
      ok: true,
      value: { servers: { a: { command: 'node' } } },
    });
  });

  it('accepts trailing commas in objects and arrays, even before a comment', () => {
    const text = `{
  "args": ["-y", "pkg",],
  "env": { "A": "1", // comment
  },
}`;
    expect(parseJsonc(text)).toEqual({ ok: true, value: { args: ['-y', 'pkg'], env: { A: '1' } } });
  });

  it('keeps comment and comma lookalikes inside strings', () => {
    const text = '{"url": "https://x.test//path", "glob": "/* not a comment */", "s": "a,]"}';
    expect(parseJsonc(text)).toEqual({
      ok: true,
      value: { url: 'https://x.test//path', glob: '/* not a comment */', s: 'a,]' },
    });
  });

  it('handles escaped quotes inside strings', () => {
    expect(parseJsonc('{"a": "say \\"hi\\" // still string",}')).toEqual({
      ok: true,
      value: { a: 'say "hi" // still string' },
    });
  });

  it('strips a byte-order mark', () => {
    expect(parseJsonc('\uFEFF{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('reports empty and comment-only files as empty', () => {
    expect(parseJsonc('')).toEqual({ ok: false, reason: 'empty' });
    expect(parseJsonc('  // nothing\n/* here */\n')).toEqual({ ok: false, reason: 'empty' });
  });

  it('reports the line and column of a syntax error without quoting the file', () => {
    const text = '{\n  "token": "sk-live-SECRET123",\n  "a": oops\n}';
    const r = parseJsonc(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('syntax');
    expect(r.line).toBe(3);
    expect(r.column).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain('SECRET123');
  });

  it('keeps line numbers stable when comments are blanked', () => {
    const stripped = stripJsonc('{ /* a\nb */ "x": 1, }');
    expect(stripped.split('\n')).toHaveLength(2);
    expect(JSON.parse(stripped)).toEqual({ x: 1 });
  });
});
