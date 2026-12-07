import { describe, expect, it } from 'vitest';
import { parseRange } from './range.js';

const sat = (start: number, end: number) => ({ kind: 'satisfiable', start, end });
const NONE = { kind: 'none' };
const UNSAT = { kind: 'unsatisfiable' };

describe('parseRange (#714)', () => {
  it.each<[string, unknown]>([
    ['bytes=0-9', sat(0, 9)], ['bytes=50-', sat(50, 99)], ['bytes=-10', sat(90, 99)], ['bytes=0-99', sat(0, 99)],
    ['bytes=99-99', sat(99, 99)], ['bytes=90-5000', sat(90, 99)], ['bytes=-5000', sat(0, 99)], ['BYTES=1-2', sat(1, 2)], ['  bytes=1-2 ', sat(1, 2)],
    ['bytes=100-', UNSAT], ['bytes=100-200', UNSAT], ['bytes=-0', UNSAT], ['bytes=99999999999999999999-', UNSAT],
    ['bytes=', NONE], ['bytes=-', NONE], ['bytes=abc', NONE], ['bytes=9-0', NONE], ['bytes=0-9,20-29', NONE], ['items=0-9', NONE], ['bytes=1-2-3', NONE], ['bytes= 1-2', NONE], ['bytes=+1-2', NONE], ['', NONE],
  ])('%j of a 100-byte object', (header, expected) => {
    expect(parseRange(header, 100)).toEqual(expected);
  });
  it('has no header: none', () => expect(parseRange(null, 100)).toEqual(NONE));
  it('an empty object satisfies no range', () => {
    for (const header of ['bytes=0-', 'bytes=0-0', 'bytes=-1']) expect(parseRange(header, 0)).toEqual(UNSAT);
  });
});
