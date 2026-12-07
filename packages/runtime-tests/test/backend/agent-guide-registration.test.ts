import { SELF, env as providedEnv, fetchMock } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../../backend/src/types';
import { BASE, json, mockNetwork, resetTables, seedApp, seedUser, session } from './helpers';

const env = providedEnv as unknown as Env;

// #720 on real D1 and the real migrations: `instructions` and `prompts` register with the tools
// through the public PUT route, are served by GET agent-guide, replaced by the next registration
// and validated before anything is written.

const listMine = {
  name: 'list_mine', description: 'My notes', operation: 'query', requires_auth: true, params: {},
  sql: 'SELECT id, body FROM notes WHERE user_id = :__user_id LIMIT 50',
};
const prompt = { name: 'review', description: 'Review the notes', body: 'Review {{topic}}.', arguments: [{ name: 'topic', required: true }] };

async function register(site: Record<string, unknown>): Promise<{ status: number; body: { error?: string } }> {
  fetchMock.get(`https://pas-data-club.${env.DATA_WORKER_HOST}`).intercept({ path: '/validate', method: 'POST' })
    .reply(200, (req) => ({ results: (JSON.parse(String(req.body)) as { statements: { id: string }[] }).statements.map((st) => ({ id: st.id, ok: true })) }));
  const res = await SELF.fetch(`${BASE}/v1/apps/club/tools`, json('PUT', { tools: [listMine], ...site }, await session('gh:admin', { roles: ['user', 'admin'] })));
  return { status: res.status, body: await res.json() };
}
const served = async () => (await SELF.fetch(`${BASE}/v1/apps/club/agent-guide`)).json() as Promise<{ instructions: string | null; prompts: unknown[] }>;

beforeEach(async () => {
  mockNetwork();
  await resetTables();
  await env.DB.prepare('DELETE FROM app_agent_guide').run();
  await seedUser('gh:admin', 'admin');
  await seedApp('club', 'gh:admin');
});

describe('agent guide registration (#720)', () => {
  it('serves nothing for an app that declares nothing', async () => {
    expect((await register({})).status).toBe(200);
    expect(await served()).toEqual({ instructions: null, prompts: [] });
  });

  it('stores the guide, replaces it on the next registration and clears it when dropped', async () => {
    expect((await register({ instructions: '# Operate\nCall list_mine.', prompts: [prompt] })).status).toBe(200);
    expect(await served()).toEqual({ instructions: '# Operate\nCall list_mine.', prompts: [prompt] });
    expect((await register({ instructions: 'Second.' })).status).toBe(200);
    expect(await served()).toEqual({ instructions: 'Second.', prompts: [] });
    expect((await register({})).status).toBe(200);
    expect(await served()).toEqual({ instructions: null, prompts: [] });
  });

  it('refuses a bad manifest with 400, writes nothing and keeps the previous guide', async () => {
    await register({ instructions: 'Keep me.' });
    for (const bad of [{ instructions: 'x'.repeat(16 * 1024 + 1) }, { prompts: [{ ...prompt, name: 'Bad Name' }] }, { prompts: [prompt, prompt] }]) {
      const r = await register(bad);
      expect(r.status, JSON.stringify(bad).slice(0, 80)).toBe(400);
      expect((await served()).instructions).toBe('Keep me.');
    }
  });
});
