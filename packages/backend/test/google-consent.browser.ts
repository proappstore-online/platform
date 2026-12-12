import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit, expect as browserExpect } from '@playwright/test';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { credentialContext, mintSession } from '@proappstore/build-core';
import { sqliteD1 } from '../src/sqlite-d1';
import { makeEnv } from '../src/test-helpers';
import type { Env } from '../src/types';
import { googleCalendarRoutes } from '../src/routes/google-calendar';
import { beginGoogleOAuth } from '../src/lib/google-calendar-oauth';

for (const [engine, browserType] of Object.entries({ chromium, webkit })) for (const width of [320, 390]) {
  it(`${engine} ${width}px: sign in, read disclosure, select Calendar only, then leave for Google`, async () => {
    const db = sqliteD1();
    db.sql.exec(`INSERT INTO users (id,provider,provider_id,login,created_at,last_login_at) VALUES ('gh:1','github','1','person',1,1);
      INSERT INTO apps (id,creator_id,created_at) VALUES ('reference','gh:1',1);
      INSERT INTO submissions (id,app_id,creator_id,status,name,category,description,created_at) VALUES ('s','reference','gh:1','published','Meeting Notes','business','Reference fixture',1);`);
    db.sql.prepare(`INSERT INTO app_connectors (app_id,name,kind,modes,events,created_at,capabilities_json,disclosure_json) VALUES ('reference','calendar','google_calendar','["oauth"]','[]',1,?,?)`)
      .run(JSON.stringify(['calendar.read', 'meet.read', 'calendar.write']), JSON.stringify({ purpose: 'Show your selected meetings and related participant records.', audience: 'People you authorize in Meeting Notes can see saved records.', retention: 'Saved records are kept until you delete them in the app.', privacy_path: '/privacy', deletion_path: '/settings/data' }));
    const env = makeEnv({ DB: db, GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret', APP_SECRET_KEK: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=' }) as Env;
    const router = new Hono<{ Bindings: Env }>().route('/v1', googleCalendarRoutes);
    // Synthetic login only. Production credential verification has separate real-runtime tests.
    router.post('/v1/auth/credentials/login', async c => {
      const body = await c.req.json();
      if (body.login !== 'person@example.test' || body.password !== 'fixture-password') return c.json({ error: 'invalid credentials' }, 401);
      return c.json({ token: await mintSession({ uid: 'gh:1', roles: ['user'], auth_time: Math.floor(Date.now() / 1000), auth_method: 'password', cred: credentialContext('first_party_session') }, env.SESSION_SIGNING_KEY) });
    });
    const temporary = await mkdtemp(join(tmpdir(), 'pas-consent-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(temporary, 'key.pem'), '-out', join(temporary, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    let API = 'https://127.0.0.1', googleUrl: URL | null = null, consentPosts = 0;
    const server = createServer({ key: await readFile(join(temporary, 'key.pem')), cert: await readFile(join(temporary, 'cert.pem')) }, async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
        const headers = new Headers(); for (const [key, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value);
        if (req.method === 'POST' && req.url?.startsWith('/v1/connectors/google-calendar/consent?')) consentPosts++;
        const response = await router.request(API + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : Buffer.concat(chunks) }, env);
        const destination = response.headers.get('Location');
        if (destination?.startsWith('https://accounts.google.com/')) {
          expect(response.status).toBe(302); googleUrl = new URL(destination);
          // Inspect the real handoff but never make a real Google OAuth request.
          res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Test Google authorization</h1>'); return;
        }
        if (destination?.startsWith('https://reference.proappstore.online/callback?error=google_cancelled')) {
          res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Test cancelled connection</h1>'); return;
        }
        res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) { res.writeHead(500); res.end(String(error)); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    API = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
    env.APP_BASE = API;
    const start = await beginGoogleOAuth(env, 'reference', 'gh:1', '/callback', '/');
    const browser = await browserType.launch();
    try {
      // A test-only certificate; production always uses the API's trusted TLS origin.
      const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 844 }, colorScheme: width === 320 ? 'light' : 'dark' });
      await context.route('https://accounts.google.com/**', route => route.abort());
      const page = await context.newPage(), errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(start.authorization_url);
      await browserExpect(page.getByRole('heading', { name: 'Connect Google to Meeting Notes' })).toBeVisible();
      await page.getByText('Use email or username', { exact: true }).click();
      await page.getByLabel('Email or username').fill('person@example.test');
      await page.getByLabel('Password', { exact: true }).fill('fixture-password');
      // A dropped login request must clear the password and permit a safe retry.
      await context.route(`${API}/v1/auth/credentials/login`, route => route.abort(), { times: 1 });
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await browserExpect(page.getByRole('alert')).toHaveText('Could not sign in. Try again.');
      await browserExpect(page.getByLabel('Password', { exact: true })).toHaveValue('');
      await browserExpect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
      await page.getByLabel('Password', { exact: true }).fill('fixture-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await browserExpect(page.getByRole('heading', { name: 'Choose access' })).toBeVisible().catch(async error => { console.error(engine, width, await page.locator('body').innerText(), (await context.cookies()).map(c => c.name)); throw error; });
      await browserExpect(page.getByText('People you authorize in Meeting Notes can see saved records.')).toBeVisible();
      await browserExpect(page.getByText('Saved records are kept until you delete them in the app.')).toBeVisible();
      await browserExpect(page.getByRole('link', { name: 'Delete saved app data' })).toHaveAttribute('href', 'https://reference.proappstore.online/settings/data');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await browserExpect(page.getByRole('checkbox', { name: 'Create and update calendar events' })).not.toBeChecked();
      await page.getByRole('checkbox', { name: 'Read related Google Meet records' }).uncheck();
      await mkdir('artifacts/google-consent', { recursive: true });
      await page.screenshot({ path: `artifacts/google-consent/${engine}-${width}.png`, fullPage: true, caret: 'initial' });
      await page.locator('form[data-consent]').evaluate((form, useDefault) => {
        const current = form as HTMLFormElement;
        const button = current.querySelector<HTMLButtonElement>('button[value=allow]')!;
        // Default/keyboard submission and a rapid second activation both keep
        // the decision value and send only one native POST.
        if (useDefault) current.requestSubmit(); else current.requestSubmit(button);
        current.requestSubmit(button);
      }, width === 320);
      await browserExpect(page.getByRole('heading', { name: 'Test Google authorization' })).toBeVisible();
      expect(googleUrl!.searchParams.get('scope')).toContain('calendar.events.readonly');
      expect(googleUrl!.searchParams.get('scope')).not.toContain('meetings.space');
      expect(googleUrl!.searchParams.get('scope')?.split(' ')).not.toContain('https://www.googleapis.com/auth/calendar.events');
      expect(errors).toEqual([]);
      const receipt = db.sql.prepare('SELECT capabilities_json,consented_at FROM google_calendar_oauth_states').get()!;
      expect(receipt.capabilities_json).toBe('["calendar.read"]');
      expect(receipt.consented_at).toBeTypeOf('number');
      expect(consentPosts).toBe(1);
      const cancelled = await beginGoogleOAuth(env, 'reference', 'gh:1', '/callback', '/');
      await page.goto(cancelled.authorization_url);
      await page.getByText('Use email or username', { exact: true }).click();
      await page.getByLabel('Email or username').fill('person@example.test');
      await page.getByLabel('Password', { exact: true }).fill('fixture-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await browserExpect(page.getByRole('heading', { name: 'Choose access' })).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await browserExpect(page.getByRole('heading', { name: 'Test cancelled connection' })).toBeVisible();
      expect(consentPosts).toBe(2);
      expect(db.sql.prepare('SELECT COUNT(*) AS n FROM google_calendar_oauth_states').get()!.n).toBe(1);
      // No stored credential can be read here, so PAS disconnects without calling Google and must say so (#727).
      db.sql.exec("UPDATE google_calendar_accounts SET status = 'connected', google_subject = '123456', email = 'person@example.test'");
      const disconnecting = await beginGoogleOAuth(env, 'reference', 'gh:1', '/callback', '/');
      await page.goto(disconnecting.authorization_url);
      await page.getByText('Use email or username', { exact: true }).click();
      await page.getByLabel('Email or username').fill('person@example.test');
      await page.getByLabel('Password', { exact: true }).fill('fixture-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByText('Use a different Google account', { exact: true }).click();
      await page.getByRole('checkbox', { name: 'Disconnect the shared Google account for apps using it' }).check();
      await page.getByRole('button', { name: 'Disconnect shared Google account', exact: true }).click();
      await browserExpect(page.getByRole('heading', { name: 'Google disconnected' })).toBeVisible();
      await browserExpect(page.getByRole('link', { name: 'your Google Account connections' })).toHaveAttribute('href', 'https://myaccount.google.com/connections');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: `artifacts/google-consent/${engine}-${width}-disconnected.png`, fullPage: true });
      expect(db.sql.prepare('SELECT status FROM google_calendar_accounts').get()!.status).toBe('disconnected');
    } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(temporary, { recursive: true, force: true }); }
  });
}
