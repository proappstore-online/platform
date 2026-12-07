import { describe, expect, it } from 'vitest';
import { MAX_INSTRUCTIONS_BYTES, MAX_PROMPTS, MAX_PROMPT_BODY_BYTES, validateAgentGuide } from './agent-guide.js';

const prompt = { name: 'weekly_review', description: 'Review the week', body: 'Review {{week}}.', arguments: [{ name: 'week', required: true }] };

describe('validateAgentGuide (#720)', () => {
  it('treats absent and null sections as no guide', () => {
    expect(validateAgentGuide(undefined, undefined)).toEqual({ guide: null });
    expect(validateAgentGuide(null, null)).toEqual({ guide: null });
    expect(validateAgentGuide(undefined, [])).toEqual({ guide: null });
  });

  it('accepts instructions and prompts', () => {
    expect(validateAgentGuide('# How\nCall x first.', [prompt])).toEqual({ guide: { instructions: '# How\nCall x first.', prompts: [prompt] } });
    expect(validateAgentGuide(undefined, [{ name: 'a-b', description: 'd', body: 'b' }])).toEqual({ guide: { instructions: null, prompts: [{ name: 'a-b', description: 'd', body: 'b' }] } });
  });

  it.each([
    ['empty instructions', ['  ', undefined], 'instructions must be a non-empty'],
    ['non-string instructions', [{ a: 1 }, undefined], 'instructions must be a non-empty'],
    ['oversized instructions', ['x'.repeat(MAX_INSTRUCTIONS_BYTES + 1), undefined], 'the limit is'],
    ['multi-byte instructions over the byte limit', ['é'.repeat(MAX_INSTRUCTIONS_BYTES / 2 + 1), undefined], 'the limit is'],
    ['prompts not an array', [undefined, {}], 'prompts must be an array'],
    ['too many prompts', [undefined, Array.from({ length: MAX_PROMPTS + 1 }, (_, i) => ({ ...prompt, name: `p${i}`, arguments: undefined, body: 'b' }))], 'max 20'],
    ['a bad name', [undefined, [{ ...prompt, name: 'Weekly Review' }]], 'name must match'],
    ['a missing description', [undefined, [{ ...prompt, description: '' }]], 'description is required'],
    ['an empty body', [undefined, [{ ...prompt, body: ' ', arguments: undefined }]], 'body must be'],
    ['an oversized body', [undefined, [{ name: 'big', description: 'd', body: 'x'.repeat(MAX_PROMPT_BODY_BYTES + 1) }]], 'body is over'],
    ['an unknown field', [undefined, [{ ...prompt, role: 'system' }]], 'unknown field'],
    ['a duplicate name', [undefined, [prompt, prompt]], 'duplicate name'],
    ['a bad argument name', [undefined, [{ ...prompt, arguments: [{ name: 'Week' }] }]], 'name must match'],
    ['a duplicate argument', [undefined, [{ ...prompt, arguments: [{ name: 'week' }, { name: 'week' }] }]], 'duplicate argument'],
    ['an undeclared placeholder', [undefined, [{ name: 'p', description: 'd', body: 'Hi {{who}}' }]], 'no argument of that name'],
  ] as const)('refuses %s', (_label, [instructions, prompts], message) => {
    const result = validateAgentGuide(instructions, prompts);
    expect('error' in result && result.error).toContain(message);
  });
});
