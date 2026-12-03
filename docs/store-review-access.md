---
description: "How the two dedicated store reviewer accounts for the PAS companion sign in, how their credentials are provisioned and how access is revoked."
---

# Store reviewer access

The companion uses two dedicated ordinary identities: `google-review` (`review:google`) and
`apple-review` (`review:apple`). They have separate generated passwords, no inbox/OTP
dependency, no GitHub credentials, and no creator or admin privileges (sessions carry the
`user` role only, even on first-party hosts). This is a real account sign-in, not a
simulation of successful location sharing. Ported from FreeAppStore
(`freeappstore-online/platform` `96f00abd`); tracked in
[#713](https://github.com/proappstore-online/platform/issues/713) and
[ops#70](https://github.com/serge-ivo/ops/issues/70).

Play reviewers need reusable credentials that work wherever they are, and the companion
otherwise pairs only through Google or GitHub sign-in. Managed test principals have no
interactive sign-in (`docs/managed-test-principals-mcp.md`).

## Verified deployment: 2026-12-03

Source `4d62c014` is deployed on `proappstore-api` (Deploy Worker run 47104453865, at
`987fb847`, which contains it; CI and Quality for `4d62c014` passed; all 3,564 backend tests and
backend type checking passed locally). Both credentials are encrypted in ops and their verifiers
are on the Worker. A live check completed the real native PKCE flow, explicit device approval
and a Run browser sign-in for `google-review` against `api.proappstore.online`, found the `user`
role only and location sharing off by default, rejected a wrong password, a cross-site form post
and a replayed sign-in, then revoked its verification device (rejected afterwards). The
`apple-review` login was checked up to the redirect. No location was recorded. Console
placement is recorded in [ops#70](https://github.com/serge-ivo/ops/issues/70); a saved credential
and API success are not store review approval.

## Review instructions

Paste into Play Console App access / App Store Connect review notes, with the username and
password in the private credential fields:

1. Open ProAppStore, then Settings, then **Sign in to ProAppStore**.
2. In the browser, choose **Reviewer sign-in** and enter the username and password from the
   private review fields.
3. Check that the code matches the phone, then tap **Connect this phone**. Return to the app.
4. Go to Sharing, then Run, then Enable, and read the explanation. Tap Start, tap Continue, and
   allow Precise location while using the app. The notification "ProAppStore is sharing your
   location - With Run" appears; Stop in the notification ends it.
5. To see the data arrive, open https://run.proappstore.online in the **same browser** used
   for pairing. Choose its normal sign-in button: that browser now offers reviewer sign-in. Use
   the same credentials.
6. **Use normal sign-in instead** exits reviewer mode in the browser. The mode cookie
   (`__Host-pas_review_mode`) only chooses a login screen; it holds no password or session and
   grants no access. A different browser must first connect a device through Reviewer sign-in
   to get the chooser.

Native pairing uses the existing PKCE flow, one-time exchange code and explicit "Connect this
phone" approval. No new phone binary or SDK release is needed.

## How it works

- `GET /v1/auth/reviewer/start` serves the form (404 until `REVIEWER_ACCOUNTS` enables an
  identity) and binds a state to the browser in the existing `__Host-pas_oauth_state` cookie.
  The state carries a `reviewer` marker, so an OAuth state is not accepted by the reviewer
  login and the reverse.
- `POST /v1/auth/reviewer/login` requires same-origin `Origin`, a urlencoded form of at most
  4 KB, a matching state cookie, and a correct password. The state is consumed on success
  (cookie deleted and recorded in D1), so a replay is refused. It then upserts only the two
  fixed users (`provider = 'reviewer'`, no email) and delivers the session through the same
  `deliverSession` path as Google/GitHub, with roles forced to `user`.
- `/v1/auth/:provider/start` redirects to the reviewer form when the review-mode cookie is set
  and a reviewer is configured; `reviewer_mode=off` leaves it. The native pairing page lists
  **Reviewer sign-in** only when a reviewer is configured.
- Responses are `no-store` with a locked-down CSP. Attempts are limited to 20 per IP per 15
  minutes, kept in D1 (`credential_login_attempts`, key `reviewlogin:<hash of IP>`), claimed
  before password hashing. There is deliberately no per-account lockout: it would let an
  attacker keep reviewers on other networks out.
- Each successful login logs only the fixed user id and destination app id.

## Provisioning and revocation

Secrets are managed only through `~/dev/ops/bin/ops`. Raw passwords belong in the encrypted
ops store and the private Play Console / App Store Connect access fields only. They must never
enter source, issue comments, logs, shell arguments or screenshots.

- `pas/GOOGLE_REVIEW_PASSWORD`: private Play Console credential.
- `pas/APPLE_REVIEW_PASSWORD`: private App Store Connect credential.
- `pas/REVIEWER_ACCOUNTS`: JSON Worker secret on `proappstore-api`; only the two fixed
  usernames, each `{enabled, salt, hash}` with a 32-byte hex salt and a 32-byte hex
  PBKDF2-SHA256 hash, 100,000 iterations (the Workers limit). Passwords have 256 random bits
  and are never human-chosen. No raw password is stored on the Worker.

Missing, malformed or disabled entries fail closed. Setting one entry's `enabled` to `false`
(or removing it) through ops rejects its login, its existing web sessions at the API
(`requireUser`, `requireClaims`) and its native device credentials. It does not erase data,
and it does not stop other PAS workers that verify a session JWT locally (host, rooms) until
that token expires. For permanent revocation or rotation, also delete the user's
`native_devices` rows and pending `native_pairings` before re-enabling. Disabling and later
re-enabling the same configuration is a temporary suspension, not token revocation.

The accounts use ordinary account-scoped data and published app permissions. Do not grant them
ownership of production apps, admin roles, personal data or funding credentials. Reviewers for
one store share one identity and can see its test data; do not collect personal information
into it. Creating these accounts does not itself submit or pass store review, and the
companion stays adults-only (child accounts never pair, #669).
