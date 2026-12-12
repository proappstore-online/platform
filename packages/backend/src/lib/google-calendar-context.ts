import type { Env } from '../types.js';
import { account, revokeErasedGrant, sealCredential, type GoogleContext } from './google-calendar-credentials.js';
import { GoogleCalendarError, googleConfigured, textInput } from './google-calendar-common.js';
import { GOOGLE_CONSENT_VERSION, googleCapabilities, googleScopes } from './google-calendar-policy.js';
import type { OAuthState, ConsentCredential } from './google-calendar-oauth.js';
import type { AppGoogleAuthorization } from './google-calendar-accounts.js';

export const contextKey = (value: unknown) => value === undefined ? undefined : textInput(value, /^[A-Za-z0-9:_-]{1,200}$/);
export const googleContext = (appId: string, key?: string): GoogleContext | undefined => key ? { appId, contextKey: key } : undefined;
export const oauthTable = (row: Pick<OAuthState, 'context_key'>) => row.context_key ? 'google_calendar_context_oauth_states' : 'google_calendar_oauth_states';
export async function contextAuthorization(env: Env, appId: string, userId: string, key: string) {
  return env.DB.prepare(`SELECT a.*, a.version AS account_version FROM google_calendar_context_accounts a
    JOIN app_connectors k ON k.app_id=a.app_id AND k.kind='google_calendar' AND k.contract_hash=a.contract_hash
    WHERE a.app_id=? AND a.user_id=? AND a.context_key=? AND a.status='connected'
    AND NOT EXISTS(SELECT 1 FROM per_app_deleted_users d WHERE d.app_id=a.app_id AND d.user_id=a.user_id)`)
    .bind(appId,userId,key).first<AppGoogleAuthorization & { email: string; context_key: string }>();
}
export async function contextStatus(env: Env, appId: string, userId: string, key: string) {
  const a = await contextAuthorization(env,appId,userId,key);
  return {configured:googleConfigured(env), connected:!!a, email:a?.email??null, version:a?.account_version??0,
    authorization_version:a?.authorization_version??0,capabilities:a?JSON.parse(a.capabilities_json):[],
    consent_version:a?.consent_version??0,consented_at:a?.consented_at??null,context_key:key,authorized_apps:0};
}
export async function disconnectContext(env: Env, appId: string, userId: string, key: string, expected: unknown) {
  if(!Number.isSafeInteger(expected)) throw new GoogleCalendarError('invalid_version');
  const before=await account(env,userId,{appId,contextKey:key});
  const changed=await env.DB.prepare(`UPDATE google_calendar_context_accounts SET version=version+1,authorization_version=authorization_version+1,status='disconnected',google_subject=NULL,email=NULL,credential_ct=NULL,credential_dek=NULL,credential_iv=NULL,scopes_json='[]',capabilities_json='[]',credential_revision=credential_revision+1,updated_at=? WHERE app_id=? AND user_id=? AND context_key=? AND authorization_version=? AND status='connected'`).bind(Date.now(),appId,userId,key,expected).run();
  if(!changed.meta.changes) throw new GoogleCalendarError('connection_changed',409);
  return {disconnected:true,provider_revoked:await revokeErasedGrant(env,before!)};
}
export async function persistContextConsent(env: Env,row: OAuthState,stateHash: string,c: ConsentCredential) {
  const context={appId:row.app_id,contextKey:row.context_key!};
  if(c.email.toLowerCase()!==row.email_hint?.toLowerCase()) throw new GoogleCalendarError('booking_account_mismatch',409);
  for(let attempt=0;attempt<3;attempt++) {
    const current=await account(env,row.user_id,context);
    if(!current||current.version!==row.account_version) throw new GoogleCalendarError('connection_changed',409);
    if(current.status==='connected'&&current.google_subject!==c.subject) throw new GoogleCalendarError('booking_account_mismatch',409);
    const version=current.version+1,authorizationVersion=row.authorization_version+1;
    const sealed=await sealCredential(env,{userId:row.user_id,appId:row.app_id,contextKey:row.context_key!,subject:c.subject,version,refreshToken:c.refreshToken,accessToken:c.accessToken,expiresAt:c.expiresAt});
    const saved=await env.DB.prepare(`UPDATE google_calendar_context_accounts SET version=?,status='connected',google_subject=?,email=?,credential_ct=?,credential_dek=?,credential_iv=?,updated_at=?,scopes_json=?,credential_revision=credential_revision+1,authorization_version=?,capabilities_json=?,contract_hash=?,disclosure_json=?,consent_version=?,consented_at=?
      WHERE app_id=? AND user_id=? AND context_key=? AND version=? AND credential_revision=? AND authorization_version=?
      AND EXISTS(SELECT 1 FROM google_calendar_context_oauth_states s JOIN app_connectors k ON k.app_id=s.app_id AND k.kind='google_calendar' AND k.contract_hash=s.contract_hash WHERE s.state_hash=? AND s.consumed_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM per_app_deleted_users WHERE app_id=? AND user_id=?)`)
      .bind(version,c.subject,c.email,sealed.keyCiphertext,sealed.dekWrapped,sealed.iv,Date.now(),JSON.stringify(googleScopes(googleCapabilities(JSON.parse(row.capabilities_json))).filter(s=>s.startsWith('https://'))),authorizationVersion,row.capabilities_json,row.contract_hash,row.disclosure_json,GOOGLE_CONSENT_VERSION,row.consented_at,row.app_id,row.user_id,row.context_key,current.version,current.credential_revision,row.authorization_version,stateHash,row.app_id,row.user_id).run();
    if(saved.meta.changes) return;
    const latest=await account(env,row.user_id,context);
    if(!latest||latest.credential_revision===current.credential_revision) break;
  }
  throw new GoogleCalendarError('connection_changed',409);
}
