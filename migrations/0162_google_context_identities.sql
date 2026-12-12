-- Optional identities are isolated from legacy shared-account lifecycle triggers.
CREATE TABLE google_calendar_context_accounts (
 app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 context_key TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 0,
 status TEXT NOT NULL DEFAULT 'disconnected' CHECK(status IN ('connected','disconnected')),
 google_subject TEXT, email TEXT, credential_ct BLOB, credential_dek BLOB, credential_iv BLOB,
 updated_at INTEGER NOT NULL, scopes_json TEXT NOT NULL DEFAULT '[]', credential_revision INTEGER NOT NULL DEFAULT 0,
 authorization_version INTEGER NOT NULL DEFAULT 0, capabilities_json TEXT NOT NULL DEFAULT '[]',
 contract_hash TEXT NOT NULL DEFAULT 'legacy', disclosure_json TEXT, consent_version INTEGER NOT NULL DEFAULT 0, consented_at INTEGER,
 PRIMARY KEY(app_id,user_id,context_key)
);
CREATE TABLE google_calendar_context_oauth_states (
 state_hash TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, context_key TEXT NOT NULL, email_hint TEXT NOT NULL,
 account_version INTEGER NOT NULL, account_status TEXT NOT NULL DEFAULT 'disconnected', authorization_version INTEGER NOT NULL DEFAULT 0,
 callback_url TEXT NOT NULL, return_to TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER,
 capabilities_json TEXT NOT NULL, contract_hash TEXT NOT NULL, disclosure_json TEXT,
 browser_hash TEXT, browser_verified_at INTEGER, consented_at INTEGER
);
CREATE INDEX google_calendar_context_oauth_expiry ON google_calendar_context_oauth_states(expires_at);
CREATE TABLE google_calendar_context_grants (
 id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, context_key TEXT NOT NULL,
 account_version INTEGER NOT NULL, authorization_version INTEGER NOT NULL,
 calendar_id TEXT NOT NULL, calendar_name TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE INDEX google_calendar_context_grants_owner ON google_calendar_context_grants(app_id,user_id,context_key);
CREATE TRIGGER google_calendar_context_account_removed AFTER DELETE ON google_calendar_context_accounts BEGIN
 DELETE FROM google_calendar_context_grants WHERE app_id=OLD.app_id AND user_id=OLD.user_id AND context_key=OLD.context_key;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id=OLD.app_id AND user_id=OLD.user_id AND context_key=OLD.context_key;
END;
CREATE TRIGGER google_calendar_context_connector_removed AFTER DELETE ON app_connectors WHEN OLD.kind='google_calendar' BEGIN
 DELETE FROM google_calendar_context_accounts WHERE app_id=OLD.app_id;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id=OLD.app_id;
 DELETE FROM google_calendar_context_grants WHERE app_id=OLD.app_id;
END;
CREATE TRIGGER google_calendar_context_contract_changed AFTER UPDATE ON app_connectors WHEN OLD.kind='google_calendar' AND (NEW.kind<>OLD.kind OR NEW.contract_hash<>OLD.contract_hash) BEGIN
 DELETE FROM google_calendar_context_accounts WHERE app_id=OLD.app_id;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id=OLD.app_id;
 DELETE FROM google_calendar_context_grants WHERE app_id=OLD.app_id;
END;
CREATE TRIGGER google_calendar_context_publisher_changed AFTER UPDATE OF creator_id ON apps WHEN OLD.creator_id<>NEW.creator_id BEGIN
 DELETE FROM google_calendar_context_accounts WHERE app_id=NEW.id;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id=NEW.id;
 DELETE FROM google_calendar_context_grants WHERE app_id=NEW.id;
END;
CREATE TRIGGER google_calendar_context_app_deleted AFTER INSERT ON per_app_deleted_users BEGIN
 DELETE FROM google_calendar_context_accounts WHERE app_id=NEW.app_id AND user_id=NEW.user_id;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id=NEW.app_id AND user_id=NEW.user_id;
 DELETE FROM google_calendar_context_grants WHERE app_id=NEW.app_id AND user_id=NEW.user_id;
END;
-- Revocation and rejected refresh cleanup are atomic with the account epoch change.
CREATE TRIGGER google_calendar_context_disconnected AFTER UPDATE OF version ON google_calendar_context_accounts
WHEN NEW.status='disconnected' AND OLD.version<>NEW.version BEGIN
 DELETE FROM google_calendar_context_grants WHERE app_id=NEW.app_id AND user_id=NEW.user_id AND context_key=NEW.context_key;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id=NEW.app_id AND user_id=NEW.user_id AND context_key=NEW.context_key;
END;

-- A new app ID is a different encrypted/consent boundary. Preserve the row's
-- epoch, but erase credentials and receipts rather than rewriting their binding.
CREATE TRIGGER google_calendar_context_app_id_changed AFTER UPDATE OF app_id ON google_calendar_context_accounts
WHEN OLD.app_id<>NEW.app_id BEGIN
 UPDATE google_calendar_context_accounts SET status='disconnected',version=version+1,authorization_version=authorization_version+1,credential_revision=credential_revision+1,google_subject=NULL,email=NULL,credential_ct=NULL,credential_dek=NULL,credential_iv=NULL,scopes_json='[]',capabilities_json='[]'
 WHERE app_id=NEW.app_id AND user_id=NEW.user_id AND context_key=NEW.context_key;
 DELETE FROM google_calendar_context_grants WHERE app_id IN(OLD.app_id,NEW.app_id) AND user_id=NEW.user_id AND context_key=NEW.context_key;
 DELETE FROM google_calendar_context_oauth_states WHERE app_id IN(OLD.app_id,NEW.app_id) AND user_id=NEW.user_id AND context_key=NEW.context_key;
END;

-- Reconsent invalidates and erases old resource receipts only within its context.
CREATE TRIGGER google_calendar_context_reconnected AFTER UPDATE OF version ON google_calendar_context_accounts
WHEN NEW.status='connected' AND OLD.version<>NEW.version BEGIN
 DELETE FROM google_calendar_context_grants WHERE app_id=NEW.app_id AND user_id=NEW.user_id AND context_key=NEW.context_key AND account_version<>NEW.version;
END;
