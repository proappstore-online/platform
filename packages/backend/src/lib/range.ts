/**
 * A single HTTP byte range (RFC 9110 §14), for public storage downloads (#714).
 *
 * - `none`: serve the whole object with 200. No header, a unit other than `bytes`,
 *   a malformed spec, or more than one range: a server may ignore a Range header
 *   it does not honor, and a multi-range answer would need multipart/byteranges.
 * - `satisfiable`: serve 206 for `start..end` inclusive, already clamped to the object.
 * - `unsatisfiable`: the range is well formed but lies outside the object: 416.
 */
type ByteRange = { kind: 'none' } | { kind: 'satisfiable'; start: number; end: number } | { kind: 'unsatisfiable' };

const SPEC = /^bytes=(\d*)-(\d*)$/i;

export function parseRange(header: string | null, size: number): ByteRange {
  const m = SPEC.exec((header ?? '').trim());
  if (!m) return { kind: 'none' };
  const [, first = '', last = ''] = m;
  if (first === '') {
    // Suffix: the last N bytes. `bytes=-` has neither end: malformed.
    if (last === '') return { kind: 'none' };
    const n = Number(last);
    if (n === 0 || size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'satisfiable', start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Number(last);
  if (last !== '' && end < start) return { kind: 'none' }; // last-byte-pos below first-byte-pos: invalid, so ignored
  if (start >= size) return { kind: 'unsatisfiable' };
  return { kind: 'satisfiable', start, end: Math.min(end, size - 1) };
}
