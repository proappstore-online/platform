import type { Env } from '../types.js';
import { toUint8 } from './bytes.js';
import { openSecret, sealSecret } from './encryption.js';
import { GoogleCalendarError, googleJson, requireGoogleConfiguration, revokeGoogleToken } from './google-calendar-common.js';

interface Account {
  app_id?: string; context_key?: string; user_id: string; version: number; status: string; email: string | null; google_subject: string | null;
  credential_ct: unknown; credential_dek: unknown; credential_iv: unknown; credential_revision: number; scopes_json: string;
}
interface Credential { appId?: string; contextKey?: string; userId: string; subject: string; version: number; refreshToken: string; accessToken: string; expiresAt: number }
export interface GoogleContext { appId: string; contextKey: string }
export const account = (env: Env, userId: string, context?: GoogleContext) => context
  ? env.DB.prepare('SELECT * FROM google_calendar_context_accounts WHERE app_id = ? AND user_id = ? AND context_key = ?').bind(context.appId, userId, context.contextKey).first<Account>()
  : env.DB.prepare('SELECT * FROM google_calendar_accounts WHERE user_id = ?').bind(userId).first<Account>();
export async function sealCredential(env: Env, credential: Credential) { return sealSecret(JSON.stringify(credential), env.APP_SECRET_KEK!); }

async function openCredential(env: Env, row: Account): Promise<Credential> {
  const credential: Credential = JSON.parse(await openSecret({ keyCiphertext: toUint8(row.credential_ct), dekWrapped: toUint8(row.credential_dek), iv: toUint8(row.credential_iv) }, env.APP_SECRET_KEK!));
  if (credential.appId !== row.app_id || credential.contextKey !== row.context_key || credential.userId !== row.user_id || credential.subject !== row.google_subject || credential.version !== row.version || !credential.refreshToken) throw new Error();
  return credential;
}

/**
 * End the Google grant behind a credential the platform has already erased; `erased` is the row as it was.
 * Google revokes the whole user + project grant, so another PAS account connected to the same Google
 * identity keeps it. Never throws: a failure here must not look like a failed disconnect.
 */
export async function revokeErasedGrant(env: Env, erased: Account): Promise<boolean> {
  try {
    const { refreshToken } = await openCredential(env, erased);
    const stillUsed = await env.DB.prepare("SELECT 1 AS used FROM google_calendar_accounts WHERE google_subject = ? AND status = 'connected' UNION ALL SELECT 1 AS used FROM google_calendar_context_accounts WHERE google_subject = ? AND status = 'connected'").bind(erased.google_subject, erased.google_subject).first();
    return !stillUsed && await revokeGoogleToken(refreshToken);
  } catch { return false; }
}

const connectedGoogleAccounts = async (env: Env, userId: string) => [
  ...(await env.DB.prepare("SELECT * FROM google_calendar_accounts WHERE user_id = ? AND status = 'connected'").bind(userId).all<Account>()).results,
  ...(await env.DB.prepare("SELECT * FROM google_calendar_context_accounts WHERE user_id = ? AND status = 'connected'").bind(userId).all<Account>()).results,
];
/** How many Google identities a person has connected, as the shared account or in an app context. */
export const countGoogleIdentities = async (env: Env, userId: string) => new Set((await connectedGoogleAccounts(env, userId)).map((row) => row.google_subject)).size;

/**
 * #731: end every Google grant of a person whose account is being deleted, shared and app-context
 * alike, while the stored tokens can still be read. Writes nothing here: the caller erases the rows
 * next, so a run that stops in between can ask Google again. Counts Google identities; `in_use` is
 * one another PAS user is still connected with, whose access a revoke would end too. Never throws
 * for a Google failure or an unreadable credential: both count as `failed`.
 */
export async function revokeAllGoogleGrants(env: Env, userId: string): Promise<{ revoked: number; in_use: number; failed: number }> {
  const rows = await connectedGoogleAccounts(env, userId);
  const result = { revoked: 0, in_use: 0, failed: 0 };
  for (const subject of new Set(rows.map((row) => row.google_subject))) {
    const inUse = await env.DB.prepare(`SELECT 1 AS used FROM google_calendar_accounts WHERE google_subject = ?1 AND status = 'connected' AND user_id <> ?2
      UNION ALL SELECT 1 AS used FROM google_calendar_context_accounts WHERE google_subject = ?1 AND status = 'connected' AND user_id <> ?2`).bind(subject, userId).first();
    if (inUse) { result.in_use += 1; continue; }
    // Every token, not only the first: Google calls a stale one invalid while a newer one still works.
    const ended = await Promise.all(rows.filter((row) => row.google_subject === subject)
      .map(async (row) => { try { return await revokeGoogleToken((await openCredential(env, row)).refreshToken); } catch { return false; } }));
    result[ended.every(Boolean) ? 'revoked' : 'failed'] += 1;
  }
  return result;
}

/** Credentials remain platform-held. A refresh may never overwrite a newer consent. */
export async function accountToken(env: Env, userId: string, expectedVersion?: number, attempt = 0, context?: GoogleContext): Promise<string> {
  requireGoogleConfiguration(env);
  const row = await account(env, userId, context);
  if (!row || row.status !== 'connected' || (expectedVersion !== undefined && row.version !== expectedVersion)) throw new GoogleCalendarError('reconnect_required', 409);
  let credential: Credential;
  try { credential = await openCredential(env, row); }
  catch { throw new GoogleCalendarError('reconnect_required', 409); }
  if (credential.expiresAt > Date.now() + 60_000 && credential.accessToken) return credential.accessToken;
  let token: Record<string, any>;
  try {
    token = await googleJson('https://oauth2.googleapis.com/token', {
      method: 'POST', body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, grant_type: 'refresh_token', refresh_token: credential.refreshToken }),
    });
  } catch(error) {
    if(context && error instanceof GoogleCalendarError && error.code === 'google_auth') {
      // A rejected context refresh cannot leave a usable credential. The revision
      // guard keeps a concurrent new consent intact; no Google-wide revoke occurs.
      await env.DB.prepare(`UPDATE google_calendar_context_accounts SET status='disconnected',version=version+1,authorization_version=authorization_version+1,credential_revision=credential_revision+1,google_subject=NULL,email=NULL,credential_ct=NULL,credential_dek=NULL,credential_iv=NULL,scopes_json='[]',capabilities_json='[]',updated_at=? WHERE app_id=? AND user_id=? AND context_key=? AND version=? AND credential_revision=?`)
        .bind(Date.now(),context.appId,userId,context.contextKey,row.version,row.credential_revision).run();
    }
    throw error;
  }
  if (typeof token.access_token !== 'string' || !token.access_token) throw new GoogleCalendarError('google_invalid_response', 502);
  if (typeof token.scope === 'string' && !(JSON.parse(row.scopes_json) as string[]).every(s => token.scope.split(' ').includes(s))) throw new GoogleCalendarError('missing_google_permissions');
  credential.accessToken = token.access_token;
  credential.expiresAt = Date.now() + Math.min(Number(token.expires_in) || 0, 3600) * 1000;
  const sealed = await sealCredential(env, credential);
  const saved = await env.DB.prepare(`UPDATE ${context ? 'google_calendar_context_accounts' : 'google_calendar_accounts'} SET credential_ct = ?, credential_dek = ?, credential_iv = ?, credential_revision = credential_revision + 1 WHERE user_id = ? AND version = ? AND credential_revision = ? AND status = 'connected'${context ? ' AND app_id = ? AND context_key = ?' : ''}`)
    .bind(sealed.keyCiphertext, sealed.dekWrapped, sealed.iv, userId, row.version, row.credential_revision, ...(context ? [context.appId, context.contextKey] : [])).run();
  if (!saved.meta.changes) {
    if (!attempt) return accountToken(env, userId, row.version, 1, context);
    throw new GoogleCalendarError('connection_changed', 409);
  }
  return credential.accessToken;
}
