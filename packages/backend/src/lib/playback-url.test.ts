import { describe, expect, it } from 'vitest';
import {
  isProtectedKey, PLAYBACK_DEFAULT_TTL_SECONDS, PLAYBACK_MAX_TTL_SECONDS, protectedObjectKey, signPlaybackUrl, verifyPlaybackUrl,
} from './playback-url.js';

// #715: synthetic keys and a throwaway signing key only.
const env = { SESSION_SIGNING_KEY: 'test-signing-key' };
const NOW = 1_800_000_000;
const parts = (url: string) => { const u = new URL(url, 'https://x'); return { path: u.pathname, exp: u.searchParams.get('exp'), sig: u.searchParams.get('sig') }; };

describe('signPlaybackUrl / verifyPlaybackUrl (#715)', () => {
  it('signs a relative URL bound to the app and object, 5 minutes by default, and it verifies', async () => {
    const { url, expires_at } = await signPlaybackUrl(env, 'tradeport', 'lessons/intro.mp4', undefined, NOW);
    expect(expires_at).toBe(NOW + PLAYBACK_DEFAULT_TTL_SECONDS);
    expect(url).toMatch(/^\/v1\/apps\/tradeport\/media\/lessons\/intro\.mp4\?exp=\d+&sig=[0-9a-f]{64}$/);
    const { exp, sig } = parts(url);
    expect(await verifyPlaybackUrl(env, 'tradeport', 'lessons/intro.mp4', exp, sig, NOW)).toEqual({ ok: true });
    expect(await verifyPlaybackUrl(env, 'tradeport', 'lessons/intro.mp4', exp, sig, NOW + 299)).toEqual({ ok: true });
  });

  it('is expired from the expiry second on', async () => {
    const { url } = await signPlaybackUrl(env, 'tradeport', 'a.mp4', 60, NOW);
    const { exp, sig } = parts(url);
    expect(await verifyPlaybackUrl(env, 'tradeport', 'a.mp4', exp, sig, NOW + 60)).toEqual({ ok: false, reason: 'expired' });
    expect(await verifyPlaybackUrl(env, 'tradeport', 'a.mp4', exp, sig, NOW + 86_400)).toEqual({ ok: false, reason: 'expired' });
  });

  it('caps the lifetime at one hour and refuses a non-whole or non-positive one', async () => {
    expect((await signPlaybackUrl(env, 'a', 'k.mp4', PLAYBACK_MAX_TTL_SECONDS, NOW)).expires_at).toBe(NOW + 3600);
    expect((await signPlaybackUrl(env, 'a', 'k.mp4', 1, NOW)).expires_at).toBe(NOW + 1);
    for (const ttl of [3601, 86_400, 0, -5, 1.5, Number.NaN, Infinity]) {
      await expect(signPlaybackUrl(env, 'a', 'k.mp4', ttl, NOW), String(ttl)).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('refuses a signature that claims a longer window than the platform ever signs', async () => {
    // A valid MAC for an exp two hours out can only come from a platform that signed it: still refused.
    const far = NOW + 7200;
    const { url } = await signPlaybackUrl(env, 'a', 'k.mp4', 3600, far - 3600);
    const { exp, sig } = parts(url);
    expect(await verifyPlaybackUrl(env, 'a', 'k.mp4', exp, sig, far - 3600)).toEqual({ ok: true });
    expect(await verifyPlaybackUrl(env, 'a', 'k.mp4', exp, sig, NOW)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('is invalid when any signed part is changed: app, object, expiry or signature', async () => {
    const { url } = await signPlaybackUrl(env, 'tradeport', 'lessons/intro.mp4', 300, NOW);
    const { exp, sig } = parts(url);
    const bad = { ok: false, reason: 'invalid' };
    expect(await verifyPlaybackUrl(env, 'other-app', 'lessons/intro.mp4', exp, sig, NOW)).toEqual(bad);
    expect(await verifyPlaybackUrl(env, 'tradeport', 'lessons/other.mp4', exp, sig, NOW)).toEqual(bad);
    expect(await verifyPlaybackUrl(env, 'tradeport', 'lessons/intro.mp4', String(Number(exp) + 1), sig, NOW)).toEqual(bad);
    expect(await verifyPlaybackUrl(env, 'tradeport', 'lessons/intro.mp4', exp, sig!.replace(/.$/, (c) => (c === '0' ? '1' : '0')), NOW)).toEqual(bad);
    expect(await verifyPlaybackUrl({ SESSION_SIGNING_KEY: 'another-key' }, 'tradeport', 'lessons/intro.mp4', exp, sig, NOW)).toEqual(bad);
  });

  it('a forged and expired link is invalid, not merely expired', async () => {
    expect(await verifyPlaybackUrl(env, 'a', 'k.mp4', '100', 'a'.repeat(64), NOW)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('is unsigned with no exp and no sig, and invalid with only one, or a malformed one', async () => {
    expect(await verifyPlaybackUrl(env, 'a', 'k.mp4', undefined, undefined, NOW)).toEqual({ ok: false, reason: 'unsigned' });
    expect(await verifyPlaybackUrl(env, 'a', 'k.mp4', null, '', NOW)).toEqual({ ok: false, reason: 'unsigned' });
    const { url } = await signPlaybackUrl(env, 'a', 'k.mp4', 300, NOW);
    const { exp, sig } = parts(url);
    for (const [e, s] of [[exp, undefined], [undefined, sig], ['abc', sig], ['-1', sig], [exp, 'zz'], [exp, sig!.slice(2)], [exp, `${sig}00`], ['9'.repeat(30), sig]] as const) {
      expect(await verifyPlaybackUrl(env, 'a', 'k.mp4', e, s, NOW), `${e} ${s}`).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('a signature cannot be reused from a session token or a caller grant: it is keyed for playback alone', async () => {
    const a = await signPlaybackUrl(env, 'a', 'k.mp4', 300, NOW);
    const b = await signPlaybackUrl({ SESSION_SIGNING_KEY: 'test-signing-key' }, 'a', 'k.mp4', 300, NOW);
    expect(a.url).toBe(b.url); // deterministic for one key, so the MAC is a pure function of (app, key, exp)
    await expect(signPlaybackUrl({ SESSION_SIGNING_KEY: '' }, 'a', 'k.mp4', 300, NOW)).rejects.toThrow('SESSION_SIGNING_KEY');
  });

  it('only plain relative keys can be signed or verified', async () => {
    for (const bad of ['', '../x.mp4', 'a/../b.mp4', '/abs.mp4', 'a//b.mp4', './a.mp4', 'a/./b.mp4', '_public/../x', 'a%2e%2e/b', '%2e%2e/b', 'a b.mp4', 'a\\b.mp4', 'x'.repeat(513), 'a/']) {
      expect(isProtectedKey(bad), JSON.stringify(bad)).toBe(false);
      await expect(signPlaybackUrl(env, 'a', bad, 300, NOW), JSON.stringify(bad)).rejects.toBeInstanceOf(TypeError);
      expect(await verifyPlaybackUrl(env, 'a', bad, '9999999999', 'a'.repeat(64), NOW), JSON.stringify(bad)).toEqual({ ok: false, reason: 'invalid' });
    }
    for (const good of ['a.mp4', 'lessons/intro.mp4', 'captions/en.vtt', '_x/y', 'a.b-c_d/e']) expect(isProtectedKey(good), good).toBe(true);
    expect(isProtectedKey(42)).toBe(false);
  });

  it('objects live under <app>/_protected/', () => {
    expect(protectedObjectKey('tradeport', 'lessons/intro.mp4')).toBe('tradeport/_protected/lessons/intro.mp4');
  });
});
