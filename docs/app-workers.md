---
description: "Build app-owned server code for scheduled jobs, webhooks and server routes using platform-managed app Workers."
---

# App workers

An app worker is the app's own server code: one Worker per app, deployed and
invoked by the platform, for the work a browser cannot do — a scheduled sync with
GitHub, a webhook from Stripe, a server-side route that holds an API key. The
design and its constraints are [ADR-009](./adr/009-app-workers.md); this page is
the developer reference.

::: info Owner deployment
App owners can deploy workers through their existing main-branch GitHub OIDC
workflow. With `APP_WORKER_OWNER_SELF_SERVE=1`, the first verified deployment
automatically enables a never-enabled app, including existing Google-owned apps.
An explicit owner or administrator stop is never undone by redeploying. An owner
can explicitly reverse their own stop; only an administrator can clear an
administrator stop. Quotas, the account ceiling, isolation and runtime limits remain
in force. The owner-approved release decision supersedes the earlier fixed
observation wait; see [ADR-009 §6](./adr/009-app-workers.md#_6-exit-criteria).
:::

## What the worker is

- **Code in `worker/`, built to `worker/dist/app.js`.** `pas create <id> --with-worker`
  adds the scaffold. On push to `main` the app's deploy workflow builds it and
  uploads the modules to the platform with GitHub OIDC — no Cloudflare credential
  is involved. An app without `worker/package.json` skips the step.
- **The platform owns the entry point.** It uploads its own entry shim beside your
  modules. The shim verifies the signature on every event (HMAC-SHA256, ±300 s) and
  only then imports `app.js`; an unsigned request gets `401` and none of your code
  runs, not even module top level.
- **No URL of its own.** The worker is reached only through platform events:
  `schedule`, `hook` and `http` (below).

## Sandbox contract

The worker receives exactly these bindings (ADR-009 §2):

| Binding | What it is |
|---|---|
| `PAS` | RPC to the platform API: `actions`, `secrets`, `storage`, `rooms`, `log` |
| `PAS_WORKER_TOKEN` | per-app token, required on every `PAS` call (the SDK passes it) |
| `PAS_EVENT_KEY` | per-app HMAC key the shim verifies events with |
| `APP_ID` | the app id |

There is **no** D1, KV, R2, queue or AI binding, and no app secret in `env`:

- **Data** goes through your registered actions — the same linted SQL every
  other caller uses — and only actions whose `callers` include `"worker"`.
- **Secrets** come from `pas.secrets.get(name)`, and only for names listed in
  `worker.secrets`.
- **Files** go to `pas.storage`, under `<app>/_worker/<key>`, never a user's files.
- **Logs** go to `pas.log`, into the app's logs with category `worker`.
  Plain `console.log` / `console.error` output and uncaught exceptions land
  there too (source `worker-console`), delivered by the platform's Tail Worker
  (`AppWorkerTail`, #308) after each invocation: at most 100 lines per
  invocation, within the worker's own log budget (below).
  The invocation id is also an incident id (#394):
  `GET /v1/apps/:appId/incidents/<invocation id>` returns those lines with the
  invocation's CPU, wall time and outcome. See the
  [monitoring runbook](./monitoring-runbook.md#following-an-incident-across-hops-394).

Outbound `fetch` to the Internet works: it leaves through the platform's egress gateway (`AppWorkerEgress`, #311), which logs the app, method and host.

## Manifest (`mcp.json`)

```json
{
  "tools": [
    {
      "name": "upsert_repo", "description": "Worker: record a repo", "operation": "execute",
      "sql": "INSERT INTO repos (id, name, synced_at) VALUES (:id, :name, :__now) ON CONFLICT(id) DO UPDATE SET name = excluded.name, synced_at = excluded.synced_at",
      "params": { "id": { "type": "integer" }, "name": { "type": "string" } },
      "requires_auth": true,
      "auth": { "caller_unscoped": { "reason": "the sync writes every repo" } },
      "callers": ["worker"]
    }
  ],
  "worker": {
    "secrets": ["GITHUB_TOKEN"],
    "schedules": [{ "name": "reconcile", "cron": "*/15 * * * *", "params": { "full": false } }]
  },
  "hooks": [
    { "name": "github", "verify": { "kind": "github-hmac-sha256", "secret": "GITHUB_WEBHOOK_SECRET" }, "to": "worker" }
  ],
  "visibility": { "mode": "private", "roles": ["viewer"] }
}
```

### `callers` (per action)

Who may run the action: any of `"user"`, `"worker"` and `"hook"`. The default is
`["user"]`, so existing actions behave as before. Two platform callers are reserved:
`"billing"` (see [app billing](./app-billing.md)) and `"native"`, which only the
companion's reviewed live relay can bind (see
[native companion](./native-companion.md#live-relay)).

- An action whose `callers` lacks `"user"` is refused on the HTTP actions route
  and hidden from the app's MCP tools. A worker-only or hook-only write can never
  be called by a signed-in user.
- A worker or hook runs as `system:worker` or `system:hook`. Neither identity holds
  any role, so a role-gated action never runs for them. An authenticated statement
  without `:__user_id` needs `auth.caller_unscoped` with a reason.
- Scheduled actions cannot declare `callers`: only the platform scheduler runs them.

### `worker`

| Field | Meaning |
|---|---|
| `secrets` | App secret names the worker may read with `pas.secrets.get`. Set values with `pas secret set NAME`. |
| `schedules` | Up to **3** entries of `{ name, cron, params? }`. `name` matches `[a-z][a-z0-9_]{0,49}`. `cron` is five-field UTC, and every minute must be a multiple of 5 (the platform ticks every 5 minutes). `params` is at most 4 KB of JSON and arrives as `event.payload`. |

### `hooks`

Up to **10** entries of `{ name, verify, to }`. Each hook gets a public URL:

    POST https://api.proappstore.online/v1/apps/<app>/hooks/<name>

`verify.kind` is the scheme the platform checks **before** any of your code runs:

| Kind | Checks | De-duplicated on | Shown as the delivery id |
|---|---|---|---|
| `github-hmac-sha256` | `X-Hub-Signature-256` | the body's SHA-256 | `X-GitHub-Delivery` |
| `stripe` | `Stripe-Signature` (timestamped, 5 min tolerance) | the event `id` in the signed body | the event `id` |
| `hmac-sha256` | a hex or base64 HMAC of the body in a header you name (`header`, `prefix`, `encoding`) | the body's SHA-256 | `id_header`, if set |
| `secret-token` | `X-PAS-Hook-Token` equals the secret | the body's SHA-256 | `id_header`, if set |
| `github-app` | fed by the platform's GitHub App (see `connectors`), not a public URL; it has no `secret` | the body's SHA-256 | `X-GitHub-Delivery` |

`verify.secret` names the app secret holding the shared secret. If the secret
is not set, every delivery is refused with `401`. `pas hook list` shows
`MISSING` for it.

`to` is `"worker"`, which delivers the hook to the worker's `webhook` handler.
It can instead be `{ "action": "<name>", "params": { … } }`, which runs one
`execute` or `batch` action as `system:hook`. Each param is either a literal or
a path into the JSON body (`$.repository.id`, `$.items[0]`). The action must list
`"hook"` in `callers`, require auth, declare `caller_unscoped` with a reason, and
have no role gate.

**Replay protection (#317).** A delivery is de-duplicated on a key taken only
from bytes the signature covers: the SHA-256 of the verified body, or, for
Stripe, the event id inside the signed body. A delivery-id header such as
`X-GitHub-Delivery` or your `id_header` is not signed. It is shown in
`pas hook deliveries` and `GET …/hook-deliveries` (`delivery_id`, next to
`replay_key`), and nothing else depends on it. So someone who has seen a signed
delivery cannot get it run again by changing its headers.

- Repeating a delivery that was received or delivered answers
  `200 {"duplicate": true}`, whatever its headers say. That includes the
  sender's own retries.
- Repeating one that failed runs it again as the next attempt. This is how
  GitHub "Redeliver" and Stripe "Resend" work.
- Two deliveries with different bodies are two deliveries, even under the same
  delivery id.
- Two deliveries with byte-identical bodies are one delivery. Real events
  differ, but if your sender can emit the same body twice for two events, put
  something unique (an id or a timestamp) in the body.
- **The window is 14 days**, the retention of the delivery log. After that, a
  captured delivery from a sender without a signed timestamp (every kind but
  `stripe`) could be accepted once more. Stripe's 5-minute signature tolerance
  closes that window.
- `secret-token` proves only that the sender knows the token, not that the body
  is theirs: anyone holding the token can send any body. Prefer an HMAC kind
  where the sender supports one.

The sender gets `202` as soon as the delivery is verified and recorded.

A hook for the worker is delivered from a queue, with retries: if the worker does
not answer 2xx, the platform tries again after 20, 40, 80, 160 and 320 seconds,
each time with `attempt` one higher and the same `id`. After the last retry the
delivery is `failed` (`dead-lettered after 6 attempts`) and is not replayed
automatically; redeliver it from the sender. A schedule run is retried the same
way, stays `queued` while it is, and counts one failure toward the breaker only if
every attempt fails.

**Recovery from cut-off processing (#319).** A delivery is recorded `received`
before it is processed. Processing can be cut off: an action hook runs after the
response, which Cloudflare ends 30 s later, and an isolate can be evicted at any
time. Each attempt therefore holds a processing lease:

| Target | Lease | Why |
|---|---|---|
| `{ "action": … }` | 5 minutes | the action runs within the 30 s after the response |
| `"worker"` | 60 minutes | the queue's retries and dead-lettering end within about 16 minutes |

While its lease runs, a `received` delivery is in progress: a repeat answers
`{"duplicate": true}`. Once the lease has passed it is stale:

- **A redelivery takes it over.** Exactly one, even when several arrive at once:
  the takeover is one conditional update, which only the first matches, under a
  fresh lease. The delivery runs again as the next attempt and counts toward
  `hook_deliveries` like any retry. A late finish of the cut-off attempt cannot
  overwrite the new one.
- **The platform's 5-minute tick fails it** when no redelivery comes. Its error
  is `processing was cut off and never finished (lease expired)`, so it shows
  in `pas hook deliveries --status failed`. Redeliver it from the sender.
- A `delivered` delivery is always a duplicate, however old.

Hooks are at-least-once. An attempt cut off after its action or worker had
already acted, but before the platform recorded it, runs again on takeover.
Handlers must be idempotent on the delivery, as they already must be for
retries.

The same tick also ends **invocations** left `running` for more than 10
minutes (the longest budget is a schedule's 5): they become `timeout`, with an
`abandoned` error. From then on their `PAS` calls and caller grant are refused.

Delivery rows are kept 14 days and invocation rows 30 days.

### `visibility`

`{ "mode": "private", "roles": [...] }` gates the whole app, including
`/.pas/worker/*`, to its team and the listed roles. See
[MCP app tools](./mcp-app-tools.md#private-apps-visibility).

The owner (or a platform admin) reads the declared value back with
`GET /v1/apps/:id/visibility`, which returns `{ mode, allowed_roles }`.
`allowed_roles` is empty for a public app. Anyone else gets a refusal, and an
unknown app id gets 404. A visitor's own answer is
`GET /v1/apps/:id/visibility/me`, which returns `{ mode, allowed }` and never
the roles.

### `connectors`

```json
"connectors": [ { "name": "github", "kind": "github", "modes": ["app", "pat"], "pat_secret": "GITHUB_TOKEN",
                  "events": ["issues", "workflow_run", "deployment_status", "check_suite"], "hook": "github" } ],
"hooks": [ { "name": "github", "verify": { "kind": "github-app" }, "to": "worker" } ]
```

`modes` is `app` (the platform's GitHub App, installed on an account whose owner
or admin approves it), `pat` (an app secret you set, named by `pat_secret`), or
both. `events` are the GitHub events delivered to the `hook`, which must use
`verify.kind: "github-app"`; the platform receives every App webhook on one
endpoint and routes it by installation, so you configure nothing per repo. An app
declares at most one github connector; its `name` is what the worker passes below.

Connect an installation from the console (owner only). The platform proves you
control the installation through GitHub before binding it; a non-admin org member
cannot. Then, in the worker:

```ts
await pas.connectors.token('github', { repo: 'org/name' });   // installation token scoped to that repo, else the PAT, else null
await pas.connectors.token('github', { mode: 'pat' });        // always the PAT
```

Installation tokens are short-lived and repo-scoped. They are not user tokens:
`viewer` and `@me` queries need `mode: 'pat'`. `mode: 'app'` never falls back to
the PAT. Until the platform's GitHub App is configured, the connect routes answer
`503 connector not configured`; `pat` mode needs only the app secret.

### Google Calendar and Meet

Declare the connector in `mcp.json`. New declarations default to Calendar-only
access; request Meet explicitly only for an eligible, implemented feature.

```json
{
  "name": "calendar",
  "kind": "google_calendar",
  "modes": ["oauth"],
  "capabilities": ["calendar.read", "meet.read"],
  "disclosure": {
    "purpose": "Show selected meetings and their related participant records.",
    "audience": "Organization members authorized to view the meeting records.",
    "retention": "Describe the app's actual retention and deletion behavior here.",
    "privacy_path": "/privacy",
    "deletion_path": "/settings/data"
  }
}
```

These are publisher disclosures, not a Google eligibility approval. Replace the
example with the app's actual behavior and implement the linked pages. Paths
must be relative to the app's own origin. Meet requires Calendar because its
records are constrained to an exact selected-calendar event. Meet data must not
be collected for performance tracking or user evaluation; see Google's
[Meet guidance](https://developers.google.com/workspace/meet/api/guides/overview).

The connector uses the PAS Google client and envelope encryption;
apps do not receive Google credentials or need app secrets. The platform operator
must enable Calendar and Meet REST APIs and register
`https://api.proappstore.online/v1/connectors/google-calendar/callback` on the
existing Google Web client. The existing sign-in callback remains registered.

Use `pas.connectors.googleCalendar('calendar', request)` from an enabled app worker.
Results are JSON objects; failures are `{error, status}` with a safe error code.
The SDK forwards the authenticated caller from an HTTP handler. Scheduled handlers
can read existing app grants but cannot connect accounts or create grants.

| Operation | Required fields / result |
| --- | --- |
| `status` | User required; returns `configured`, `connected`, `email`, shared-account `version`, per-app `authorization_version`, personally granted `capabilities`, `consent_version` and `consented_at`, plus `authorized_apps`: how many of the person's apps share the account (a count only, never which). |
| `start` | User required; `callback_path` and `return_to` are relative app paths. Optional `capabilities` selects a subset of the declaration. Returns a **PAS-owned consent URL**, not a direct Google URL. |
| `complete` | Same user/app required; one-use `code`, `state`. Returns relative `return_to` and account `email`. |
| `calendars` | Authorized user required; optional `page_token`; returns readable exact IDs in `calendars` and `next_page_token`. |
| `grant` | Authorized user required; exact `calendar_id` (not `primary`). Returns `grant_id`, `user_id`, calendar metadata and account email. |
| `grant_status`, `revoke_grant` | `grant_id`, restricted to the current app. |
| `events`, `event` | `grant_id`; `events` takes optional `page_token`, returns `items` and `nextPageToken`; `event` requires `event_id`. |
| `instances` | `grant_id`, recurring `event_id`, `starts_at`, `ends_at` (epoch ms), optional `page_token`. Lists one exact series, including cancelled exceptions. Range is at most 31 days, within the past 28 / next 30 days. Returns `items` and `nextPageToken`. |
| `conferences` | `grant_id`, `event_id`, `meeting_code`, `starts_at`, `ends_at` (epoch ms), optional `page_token`. Requires the exact live event and a completed meeting in the last 28 days. |
| `participants`, `sessions` | `grant_id`, `resource`, `receipt` from the preceding list, optional `page_token`. |
| `disconnect_app` | User required; `expected_version` is the app's `authorization_version`. Removes only this app's authorization, grants and pending consent. |
| `disconnect_account` | Authorized user required; `expected_version`. Erases the platform account credential and invalidates all its app grants. If any other app is authorized, `acknowledged_apps` must equal `status.authorized_apps`, sent after showing the user that every app loses Google; otherwise `cross_app_acknowledgement_required` (409). An app connected after the warning makes it fail closed with `connection_changed`. Returns `disconnected` and `provider_revoked` (see below). |

### Separate Google accounts for app contexts (#733)

Omit `context_key` to retain the shared-account behavior above. To connect a
separate booking identity, derive an opaque key from the authorized app domain
scope (for example `brand:` plus SHA-256 of the canonical organization/brand tuple).
Keys are 1–200 ASCII letters, digits, colon, underscore or hyphen. A context is
bound to the app and initiating PAS user; it does not grant brand permissions.
The app must check those permissions before every request.

Pass `context_key` to `status`, `start`, `calendars`, `grant` and `disconnect_app`.
Context `start` also requires `email_hint`: the Google account the owner intends
to use. The platform personally authenticates the PAS actor, displays the separate
account choice and app disclosures, and verifies the Google email after OAuth.
Selecting another Google account fails without replacing existing connections.
The account chosen for Google access does not change the person's PAS sign-in.
`complete` resolves the context from one-use state; callers cannot substitute it.

Context grants return `context_key`. Every context grant read or event write must
supply `expected_context`, derived independently from the app's authorized scope;
a missing or different value fails `context_mismatch`. The platform selects the
credential from the grant, never from a caller-selected Google identity. Legacy grants have no context binding and remain compatible even when an app
sends `expected_context`: the platform uses that exact saved legacy grant and its
existing Google identity, never a different account or a replacement grant. Such
receipts do not return `context_key`. Apps must keep that identity visible and
change the saved grant only after explicit owner selection. A stale context grant
never falls back to a shared credential; its opaque ID has no legacy grant row. Do not replace an app's saved brand grant until
the owner explicitly saves the selected calendar after consent.

Reconnection affects only that context's account epoch and grants. A context
`disconnect_app` uses its `authorization_version` as `expected_version`, erases
its encrypted credentials and invalidates only that context's grants and pending
flows. Context requests cannot call `disconnect_account`. Shared account changes
leave context connections intact. Connector removal, disclosure changes, publisher
transfer, app-ID rename and per-app user deletion remove context access too. Context token
refresh uses separate credential revisions and cannot update a shared account.

### Connection management by the person (#537)

An app's own button is not the only control. The signed-in person manages their
connections directly with the platform, under `/v1/connectors/google-calendar/connections`.
These routes accept only a first-party person session: an app-bound, workload,
machine or unproven credential gets `personal_sign_in_required`.

| Route | Effect |
| --- | --- |
| `GET /connections` | Also returns separate `contexts` (`app_id`, `context_key`, `email`, capabilities and consent/version fields). The shared account (`email`, `version`) and each app that can use it: `app_id`, `name`, `capabilities`, `authorization_version`, `consent_version`, `consented_at` and `legacy` (access that predates platform consent, shown without a consent receipt). Includes the cross-app `warning`. |
| `POST /connections/apps/:appId/revoke` | `{ expected_authorization_version }`. Revokes that one app's authorization, grants and pending consent. Other apps and the shared account are untouched, and the app can ask to connect again. |
| `POST /connections/apps/:appId/contexts/revoke` | `{ context_key, expected_authorization_version }`. Ends just that context; other brands, apps and the shared account retain access. |
| `POST /connections/disconnect` | `{ expected_version, acknowledged_apps }`. Disconnects the shared Google account for **every** app. Needs a recent sign-in, and `acknowledged_apps` must equal the number of app authorizations that will end (checked again inside the update, so an app connected after the warning fails closed). Returns `disconnected` and `provider_revoked`. |

Neither route deletes records an app already saved. The person uses these routes
in the dashboard, under **Connected accounts**
(`https://dashboard.proappstore.online`, proappstore-online/dashboard#3).

Every shared-account disconnect (this route, the `disconnect_account` operation
and the consent page) erases the platform credential first, then asks Google to
revoke the grant (#727). The local disconnect stands whatever Google answers.
`provider_revoked` is `true` when Google confirmed the revocation or no longer
recognised the token. It is `false` when Google failed or timed out, the stored
credential could not be read, or another shared/context credential is connected to the same
Google identity. Google's revocation covers the person's whole grant to PAS, so
in that last case PAS does not call Google, to keep the other account working.
When it is `false`, point the person to https://myaccount.google.com/connections.
Removing PAS there ends access for every PAS account using that Google identity.
Because Google sign-in to PAS uses the same Google client, Google may ask the
person to approve PAS again at their next Google sign-in. Revoking a single app
never calls Google, because other apps may use the shared grant.

#### What the platform keeps, and what deletes it

| Data | Deleted when |
| --- | --- |
| Shared Google account ID, email, encrypted tokens, granted scopes | The person disconnects the shared account. PAS erases them first, then asks Google to revoke the grant, so they are gone even when `provider_revoked` is `false`. Removing the last app does **not** delete them: the account stays connected, with no app able to use it, until the person disconnects it, for example in the dashboard under **Connected accounts**. Removing PAS in the Google Account stops access but does not delete them either. After a disconnect, a row with the PAS user ID, status, version numbers and update time remains, with no Google data. |
| Shared-account app authorization and consent receipt; calendar grants (calendar ID and name) | The app is removed, the person deletes their account in that app, the app's declaration or publisher changes, the app is deleted, or the shared account is disconnected. Reconnecting an app replaces its receipt and deletes its old grants. A single grant ended with `revoke_grant` stops working at once and is deleted by the next daily cleanup. |
| Shared-account connection request, used or not (PAS user ID, app ID, return path, requested capabilities, disclosure text) | The person declines it, any event in the row above except a reconnection or `revoke_grant`, or the daily cleanup once it has been expired for one day. |
| Separate booking account ID, email, encrypted tokens and consent receipt | That context is disconnected, the app's declaration or publisher changes, the app is removed/deleted, or the person deletes their app account. An app-ID rename clears the credential and requires fresh consent. A shared-account disconnect leaves these separate connections intact. Context disconnect retains only the PAS/app/context identifiers and version/consent metadata, without Google identity, tokens or granted scopes. |
| Context calendar grants (calendar ID and name) | Context reconsent deletes its old grants; context disconnect or the lifecycle events above delete its grants. `revoke_grant` stops one at once; the next daily cleanup deletes revoked context grants. Active grants are kept regardless of age. |
| Context connection request, used or not (including the requested booking email) | The person declines it, its context is disconnected, the app's declaration/publisher/ID changes, or the person/app account is removed; otherwise daily cleanup deletes it once expired for one day. A pending or recently expired request remains available for recovery. |
| Connector log lines | Not deleted by the connector; they expire with the platform's logs. They hold a step and an error code, with no user, token or calendar data. |

Calendar events and Meet records pass through to the app and are not stored by
the connector. D1 point-in-time recovery can hold deleted rows for up to 30 days.
Tokens in it are still encrypted; emails, calendar IDs and calendar names are not.

#### What is checked, and what the publisher attests

Registration checks that the disclosure is complete, that its links are paths on
the app's own origin, and that the capabilities are known. A changed disclosure
ends existing consent. The platform **cannot** check that the purpose, audience
or retention text is true, or that the links lead to a real privacy or deletion
page: a single-page app answers 200 for any path. The publisher attests those.

Before publishing a disclosure, the publisher:

1. lists every table, file and log where the app keeps data from Google,
   including account emails, calendar IDs and names, attendee addresses and event
   or Meet links;
2. states for each what deletes it. "Until the organization deletes it" is
   acceptable; the platform sets no period;
3. links `privacy_path` and `deletion_path` to pages that say this and say how to
   delete the data;
4. has a test with synthetic data that runs the deletion and finds no remaining
   rows.

The public callback only forwards code/state to the pinned app origin; the app
posts them to its authenticated worker for `complete`. Remove the code from SPA
history. State expires after ten minutes and cannot be replayed or completed by
another user. Connecting in one app does not authorize another app. Reconnection
preserves the shared account version when the Google identity is unchanged and
increments only this app's authorization revision, invalidating only its old
calendar grants. Other apps and their pending requests survive. A different
Google identity returns `google_account_mismatch` without replacing credentials;
use an explicitly explained global disconnect before changing the shared Google
account. Credential refresh uses its own revision so an older refresh cannot
overwrite a newer consent's credential or permissions. Publisher transfer
invalidates only that app's authorization, grants and pending callbacks.

First-time flows record whether the shared account was disconnected when they
started. Two apps may start before either is connected and complete against the
same Google identity without invalidating each other. A later global disconnect
still cancels every pending flow. Consent persistence makes at most three
shared-credential save attempts after write conflicts; it never exchanges the one-use Google code
again or overwrites a newer authorization for the same app. Migration 0127 adds
the starting-state and browser-proof markers without changing existing grants.
Older pending flows retain their previous epoch checks. Browser bindings
without recorded first-party sign-in proof must reauthenticate; already approved
pending flows without this proof must restart. New receipts use consent version
2, while existing receipts retain their original version. The publisher contract
hash stays unchanged when its disclosures and capabilities are unchanged.

Deleting a user's account in an app also revokes that user's calendar grants,
app authorization and pending consent for that app, removing the platform's
app/user grant metadata as well. This is enforced by the
platform for every app, including scheduled reads; apps do not need a custom
connector cleanup handler. A deleted app account cannot start a new connection
(`app_account_deleted`). Shared Google credentials and connections in other apps
are preserved. Reads recheck authorization before provider calls and before
returning data, so a response arriving after revocation is discarded. Requests
already sent to Google cannot be recalled, and data already delivered to an app
is subject to that app's retention and deletion controls.

The PAS consent screen first verifies the initiating PAS account using existing
OAuth or credential sign-in. Only a fresh, personally authenticated first-party
session may bind consent; app-bound, workload and unproven sessions are refused.
The exact PAS-owned query-code receiver gets this credential context without
elevating API session roles or delivering its JWT to an app.
It uses a host-only HttpOnly browser cookie,
same-origin POST and CSRF proof. Opening a page never grants access. The user
sees the app's identity, purpose, audience, retention and deletion links and may
omit Meet. Only then does PAS request the selected Google scopes. Returned
Google scopes must also preserve the shared account's existing permissions;
those wider provider scopes never authorize another app to use a capability it
has not personally received. Direct callback/completion cannot bypass platform
consent. The app authorization retains the accepted disclosure snapshot,
capabilities, contract hash, consent version and timestamp; per-app deletion
removes that receipt too.

An unchanged deployment preserves its connector contract. Removing the connector,
changing its capabilities/disclosures, or transferring the publisher revokes
that app's grants and pending consent. Returning to an earlier declaration does
not restore old consent. Apps must reconnect after a contract change.

Migration 0126 preserves existing connections as legacy authorizations with
`consent_version: 0`, rather than inventing consent evidence. It expires old
pending OAuth flows, which must restart. Unchanged legacy declarations continue
to serve existing grants; fresh consent requires complete disclosures. New
Google declarations without disclosures are refused at registration. There is
no automatic new grant or scope expansion during migration.

An app must enforce its own tenant/role checks before granting or using calendar
access. Store only the opaque grant ID and metadata, verify its `user_id` and
`calendar_id` if metadata is user-writable, and revoke the old grant when replacing
it. Disconnecting a tenant should revoke only its grant, not the shared account.
A grant authorizes the app worker to read the selected calendar; it is not an
application-user credential and must not be exposed as a public endpoint.

Events are bounded to the past seven / next thirty days, 100 per page, without
descriptions or attachments. Meet conference/participant results include a signed
five-minute `receipt` for their `name`; child queries require this receipt and
cannot switch grants or parent resources. Participants include provider display names,
stable signed-in identities, anonymous/phone identity types, and first/last sighting
times. Names are labels, not verified identities; apps must apply tenant permissions
and their retention policy before displaying or storing them. Use
stable Google `users/<id>` identities, not display names or RSVP, for attendance.
Provider calls have ten-second timeouts and a 1 MB response cap. Each connector
operation counts toward the existing worker invocation budget; apps must bound
pagination and report incomplete results as errors, never absence.

## The SDK: `@proappstore/sdk/worker`

```ts
import { defineAppWorker } from '@proappstore/sdk/worker';

export default defineAppWorker({
  async scheduled(event, pas) { /* event.name is the schedule, event.payload its params */ },
  async webhook(event, pas) { /* event.hook.headers, event.hook.body (exact bytes) */ },
  async fetch(request, pas) { return Response.json({ ok: true }); },
});
```

Every handler receives the event, plus a `pas` client bound to this invocation:

| Call | Does |
|---|---|
| `pas.actions.call(name, params?)` | Runs one registered action. |
| `pas.actions.batch([{ name, params }])` | Runs many actions in one transaction, at most 500 statements and 1 MB. It counts as one `PAS` call. |
| `pas.secrets.get(name)` | Returns a secret listed in `worker.secrets`, otherwise `null`. |
| `pas.storage.put(key, body, { contentType? })` / `get(key)` | Reads and writes worker files, at most 10 MB each. |
| `pas.storage.signUrl(key, { expiresIn? })` | An expiring URL for the protected object `<app>/_protected/<key>` (#715), for a `<video>` or `<track>`. Resolves `{ url, expires_at }`, or `null` when there is no such object. See [Protected media](#protected-media-expiring-playback-urls-715). |
| `pas.rooms.publish(roomId, data)` | Sends `data` as an event to every client connected to that room of your app, as `system:worker` (#351). Resolves `{ delivered }`. See [Rooms](#rooms-notify-connected-clients). |
| `pas.email.send(input)` / `get(id)` / `identities()` | Verified app email (#566): send from one of the app's approved, administrator-attested sender addresses; read a send record with its delivery events; list the identities. No `from` is accepted. Resolves `{ id, status, providerId, from, to, createdAt, acceptedAt, errorCode, replayed }` where `accepted` never means delivered. Rejects before any provider call with `<Class>: <code>` (`Forbidden: sender_revoked`, `RateLimited: quota_burst`, `Unavailable: email_not_configured`, ...). Replies and delivery events arrive as `pas.email.*` hook events. Full contract: [Verified app email](./verified-app-email.md). |
| `pas.apps.query(appId, action, params?)` | Reads another app's **public, read-only** action (#599) with exactly an anonymous HTTP caller's rules (same validation, row limit, response cache and rate limit, counted per target app and calling app). Resolves the raw answer `{ rows, meta }`. Never runs as `system:worker` or a user. Rejects `Forbidden` for anything that is not a public query action of a published, non-private app, with one answer whether or not the action exists; `BadRequest`, `RateLimited` or `Failed` otherwise. Outbound `fetch` to `*.proappstore.online` stays blocked; use this instead. |
| `pas.log(level, message, fields?)` | Appends to the app's logs. Resolves `false` when the worker's daily log budget is spent (the line is dropped; the invocation carries on). |

`event` is `{ id, type, name, attempt, issuedAt, payload }`. For a hook it also
carries `hook: { headers, body }`. `hookBody(payload)` decodes an envelope body
back to bytes.

### Protected media: expiring playback URLs (#715)

Members-only video and captions must play in a native `<video>` and `<track>`, which cannot send a session,
and a public storage URL can be fetched by anyone who has the link. Store such files as **protected objects**
and let the worker hand out an expiring link.

1. **Upload as the app owner** with `storage.upload('_protected/lessons/intro.mp4', file)`. Protected objects
   live at `<app>/_protected/<path>`: only the app owner can write or delete them, `GET /public/*`, the user's
   private files and `/files` never serve them, and the upload returns no URL. `<path>` is a plain relative path of
   `[A-Za-z0-9_.-/]` (at most 512 characters; no empty, `.` or `..` segment). The single-request cap (50 MB)
   still applies.
2. **Verify access in your own worker action, then sign.** The platform checks that the call comes from your
   worker, not who is watching, so check the user first:

   ```ts
   // inside an http or action handler, after you have confirmed this user may watch the lesson
   const link = await pas.storage.signUrl('lessons/intro.mp4', { expiresIn: 600 });
   if (!link) return notFound();            // no such object
   return json({ src: link.url, expires_at: link.expires_at });
   ```

   `expiresIn` is whole seconds from 1 to 3600 (default 300); anything else rejects with `BadRequest`, and so does a
   key with `..`, an empty segment or a `%`. The result is `null` when the object does not exist, so a key cannot be
   probed through it.
3. **Play it.** `url` is relative (`/v1/apps/<app>/media/<path>?exp=…&sig=…`): prefix it with
   `https://api.proappstore.online`, or with `/.pas/api` on the app's own origin (on a private app the host's visibility
   gate then applies to the request as well). Hand the finished URL to the element:
   `<video src="…"><track kind="captions" src="…" srclang="en"></video>`. A `<track>` from another origin needs
   `crossorigin="anonymous"` on the `<video>`.

What the platform enforces on `GET /v1/apps/:appId/media/<path>`:

| Request | Answer |
|---|---|
| a valid, live link | `200`, or `206` for a `Range`, exactly as public downloads answer ranges (#714); `Cache-Control: private, no-store`, `Accept-Ranges`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and the sandbox CSP for an active-document type |
| no `exp` and no `sig` (a session alone does not help) | `401` |
| expired, or the app, path, expiry or signature changed, or a window longer than one hour | `403` |
| a valid link to an object that is gone | `404` |

The signature is an HMAC over `['v1', app, path, exp]` with a key derived for this purpose, so a link cannot be
moved to another app or object, lengthened, or confused with a session. Nothing is stored. A link is a bearer
credential until it expires: a user you stop admitting keeps a link already issued for at most its lifetime, so
keep `expiresIn` short and re-sign on each page view. A signed link does not pass through the app's visibility gate
at serve time, because a media element cannot sign in; access was decided when your worker signed it.

### Rooms: notify connected clients

`pas.rooms.publish(roomId, data)` (#351, ADR-010) turns a write into a push: after
the worker changes state, it tells the clients watching that state to update.

```ts
export default defineAppWorker({
  async webhook(event, pas) {
    const { campaignId, doorId, userId } = JSON.parse(new TextDecoder().decode(hookBody(event.payload)));
    await pas.actions.call('mark_door', { id: doorId });                                  // 1. write the state
    await pas.rooms.publish(`doors:${campaignId}`, { type: 'door_updated', id: doorId });  // 2. tell the campaign
    await pas.rooms.publish(`user:${userId}`, { type: 'notification' });                   // 3. and that one user
  },
});
```

And in the browser:

```ts
const room = app.rooms.join(`doors:${campaignId}`);
const refetch = () => loadDoors(campaignId);   // your action call: the data stays in actions
room.onEvent(() => refetch());                  // an event says "this changed"
room.onReconnect(() => refetch());              // anything published while disconnected was missed
```

- **Rooms are your app's only.** The app comes from the worker's binding, so a
  worker can never reach another app's rooms.
- **Who receives it** is whoever the room admits: `user:<uid>` admits only that
  user, and a room under a pattern you declare in `mcp.json` `rooms` admits only
  the users your authorize action allows (see
  [MCP app tools → Rooms](./mcp-app-tools.md#rooms-rooms-who-may-join-and-app-worker-events)).
  Publish into such rooms anything user- or tenant-specific.
- **Not persisted.** `{ delivered: 0 }` means nobody was connected; that is not an
  error. Events carry `seq`, one more per event in the room, and the SDK's
  `onReconnect` fires after every restored connection: refetch then. Keep polling
  only as the disconnected fallback.
- **Errors** (the call rejects): `InvalidRoom` (ids are `[A-Za-z0-9][A-Za-z0-9:_.@-]{0,127}`),
  `BadRequest` (not JSON), `PayloadTooLarge` (over 4 KB serialized), `RateLimited`
  (over 60 a minute for the app). It always publishes as `system:worker`, also
  inside a browser request's caller grant.

### `fetch`: browser routes

A request from the app's own page to `/.pas/worker/<path>` reaches `fetch` as a
standard `Request`:

- **Who:** signed-in users only, with the same CSRF rules as `/.pas/api`.
- **Request:** at most 11 MiB: a full worker file (10 MiB) plus 1 MiB of `multipart/form-data`
  framing (#385). A larger body is refused with `413` before it is read and before the worker runs.
  It is never retried.
- **Actions:** inside the request, `pas.actions` run **as that user**, with their
  rows and their role gates. The platform passes a 30-second caller grant for
  this. Only actions whose `callers` include `"user"` can run this way. The
  grant works only inside the request it came with (#318). It must be used with
  that request's own invocation, which the SDK passes for you, while the request
  is running. Keeping it for a later request, a schedule or a hook gets
  `Unauthorized`.
- **Response:** at most 11 MiB, so a stored document can be downloaded back. Only `Content-Type`
  and `ETag` pass through, and `Cache-Control` is always `private, no-store`.

```ts
// web: const res = await fetch('/.pas/worker/v1/report', { credentials: 'include' });
// SDK: await pro.worker.fetch('/v1/report')
```

### Worker-backed actions (`"operation": "worker"`)

An action can be answered by the worker itself, for what SQL cannot do: call an external API with an app secret,
decrypt a sealed value, send an invitation. It is declared in `mcp.json` like any action, so it has a params schema,
roles, `step_up` and an MCP tool, and the platform checks all of that before the worker runs. Because it is a normal
action route, the app's page, a personal app token and the MCP server all call it the same way.

```json
{
  "name": "invite_member_to_github",
  "description": "Invite a person to the GitHub org and teams. Managers only.",
  "operation": "worker",
  "worker": { "path": "/actions/invite-member" },
  "params": {
    "org_id": { "type": "string" },
    "person_id": { "type": "string" },
    "teams": { "type": "string", "optional": true, "description": "Comma-separated team slugs" }
  },
  "requires_auth": true,
  "auth": { "app_roles": ["manager"] }
}
```

The worker side. The request is a plain `POST` to the declared path, so it arrives in `fetch`. The `pas` client it
gets is already bound to the caller's grant, so `pas.actions.call` runs **as the person who clicked**: with their rows
and their role gates. It does not need to touch the grant itself.

```ts
import { defineAppWorker } from '@proappstore/sdk/worker';

export default defineAppWorker({
  async fetch(request, pas) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/actions/invite-member') {
      const { action, params } = await request.json() as { action: string; params: { org_id: string; person_id: string; teams?: string | null } };
      if (action !== 'invite_member_to_github') return Response.json({ error: 'unknown action' }, { status: 404 });

      // Defence in depth: the platform already ran the manifest's role gate. Check the real rule again, as the
      // caller, through an existing role-gated action. A non-manager gets Forbidden here, whatever the route.
      await pas.actions.call('list_org_members', { org_id: params.org_id }); // callers: ["user", "worker"], auth.app_roles: ["manager"]

      const key = await pas.secrets.get('GITHUB_APP_PRIVATE_KEY'); // listed in worker.secrets; never returned or logged
      const res = await fetch('https://api.github.com/orgs/example/invitations', { /* ...signed with key... */ });
      if (!res.ok) return Response.json({ error: 'GitHub refused the invitation' }, { status: 502 });
      return Response.json({ invitation_id: (await res.json() as { id: number }).id, state: 'pending' });
    }
    return new Response('not found', { status: 404 });
  },
});
```

What the platform does, in order, on `POST /v1/apps/<app>/actions/<name>`:

1. The checks every action gets: the app's visibility, a session or a personal app token, `auth.platform_roles` and
   `auth.app_roles`, `step_up` (a token can never step up), and, for a token, its scopes. A read-only token is
   refused unless the action says `"read_only": true`.
2. `params` are checked with the same rules as a SQL action (`resolveToolParams`): a missing required param is a
   `400`, defaults apply, types are coerced, and a param the manifest does not declare is dropped.
3. `"dry_run": true` (app owner and team only) stops here and answers `{ "dry_run": true, "state": "live" }`. The
   worker is not called.
4. The app must have an enabled, deployed worker, otherwise `409`.
5. The worker is invoked exactly as for a browser request to `/.pas/worker`: an `http` event with a 30-second caller
   grant for the authenticated user (the session user, or the token's user), a 30-second budget, no retry.

What the worker receives:

| | |
|---|---|
| Method and path | `POST <worker.path>`, no query string |
| Headers | `content-type: application/json` |
| Body | `{ "action": "<tool name>", "params": { ...resolved params, optional ones as null when absent } }` |
| Caller | in the envelope, not the body: the worker's `pas.actions.call` runs as that user |

What the caller gets back:

| Worker answers | The action answers |
|---|---|
| 2xx and a JSON body | the same status and body |
| 4xx or 5xx | the same status and the worker's body, so its `{ "error": "..." }` reaches the caller |
| quota spent | `429` with `Retry-After` |
| no answer in 30 s | `504` |
| not a valid reply | `502` |

Only `Content-Type` and `ETag` pass through, and the response is always `Cache-Control: private, no-store`.

Rules (enforced at registration):

- `worker.path` starts with `/`, is at most 200 characters, and holds only letters, digits and `. _ ~ - /`: no
  query, no `..`.
- The action has no `sql` and no `statements`, and `requires_auth` is `true`: there are no public worker actions.
- `callers` is omitted or `["user"]`. A `worker` or `hook` caller makes no sense for it.
- It cannot be scheduled.
- Its `worker.path` is reachable only through the action route. A browser request to that path under `/.pas/worker` is refused with `403`, because the action route is where the platform checks `auth`, `step_up`, token scopes and the staged state before the worker runs.
- `read_only: true` declares that it only reads. Without it the action counts as a **write**: a read-only app
  token and MCP read-only mode (`MCP_READ_ONLY`) refuse it, and the MCP tool is annotated as destructive.
- `sensitive: true` declares that params and response are secrets (a tax file number, a key). The platform
  never writes either to a log or an audit row for any action, so this flag is a promise the app keeps:
  do not log them in the worker either. Every worker action is audited, role-gated or not: one `app_action_audit` row
  with the action, the actor, the role that granted it (empty when none did), the time and the status. Only a call the
  worker answered with a 2xx is recorded; a dry run is never recorded. The MCP audit log holds the tool and app, never the params.

See also [MCP app tools](./mcp-app-tools.md#worker-actions).

## Delivery is at least once

`schedule` and `hook` events can arrive more than once: a retry, a redelivery, or
a replay inside the signature window. **Make every handler idempotent on
`event.id`.** The `id` stays the same across retries.

- Write with `INSERT … ON CONFLICT DO UPDATE` or a uniqueness check.
- Never write with a blind `INSERT` or an increment.

`http` events are the exception: they are never retried.

## Limits

| Limit | Value |
|---|---|
| CPU per invocation | 30 s |
| Wall clock | schedule 5 min · http 30 s · hook 60 s (delivered by a queue after the `202`) |
| `PAS` calls per invocation | 200, counted on the platform side. Outbound `fetch` counts toward the runtime subrequest limit, not this budget. |
| `PAS.actions.batch` | 500 statements, 1 MB body |
| Schedules | ≤ 3 per app, ≥ 5 min apart, minutes on the 5-minute tick |
| Schedule failures | 5 in a row disable the schedule and raise one alert. Redeploying the manifest re-enables it. |
| Run now | one manual run per schedule per minute; it is queued at once (status `queued`) |
| Browser requests (`/.pas/worker`) | request and response bodies ≤ 11 MiB each |
| Hooks | ≤ 10 per app, body ≤ 5 MB |
| `pas.apps.query` | the public anonymous limit: 120 calls a minute per (target app, calling app); each call is one `PAS` call |
| `pas.email.send` | per app 500 a day, per sender address 300 a day, 30 a minute per app, 10 recipients a message (an admin can override per app); each call is one `PAS` call |
| `pas.rooms.publish` | `data` is JSON, ≤ 4 KB serialized; 60 publishes a minute per app; each publish is one `PAS` call |
| Worker files | 10 MB per object |
| Invocation history | 30 days; hook deliveries 14 days |

**Worker logs have their own budget (#316).** `pas.log` lines and console
output count against a worker log budget of 50,000 lines per app per UTC day.
That counter is `log_entries` on `GET /v1/apps/:id/worker/usage`, and the
limit is `worker_log_limit`. It is separate from the app's log quota, which the
app's browser clients and anonymous log ingestion spend, and from the
platform's server operation-failure rows, which have a 10,000-row daily budget
of their own (#372). Over the budget, lines
are dropped and `pas.log` resolves `false`. Nothing else changes: the
invocation runs, a schedule run still succeeds, and no breaker counts it.

Logging never decides whether your worker runs. A flood of anonymous log
batches against your app, or a chatty worker of your own, can use up a log
budget, but only `invocations`, `cpu_ms` and `hook_deliveries` (below) can stop
an invocation. Log a summary per run, not a line per item, to keep your lines
inside the budget.

## Daily quotas

Each app has a usage quota per UTC day (#275). The quota is checked before any
work starts, and usage resets at 00:00 UTC.

| Quota | Default | Counts |
|---|---|---|
| `invocations` | 5,000 | every invocation: schedule runs, hook deliveries to the worker, and `/.pas/worker/*` requests |
| `cpu_ms` | 3,600,000 (1 h) | wall-clock time of invocations, labelled `cpu_ms_source: "wall"`. A proxy known when the invocation returns; the worker's real CPU time is recorded per invocation (below) but not metered |
| `hook_deliveries` | 2,000 | verified, non-duplicate deliveries to any hook (worker or action) |

The defaults are provisional: they will be revisited with measured usage before
app workers open to all apps. A platform admin can raise one app's quotas with
`PUT /v1/admin/apps/:id/worker-quotas`.

What happens over quota:

- **Schedule:** the run fails with `quota exceeded`. It does not count toward
  the five-failure breaker: signed-in visitors spend the same `invocations`
  quota through `/.pas/worker/*`, so counting it would let one of them disable
  your schedules. The next run after the quota resets at 00:00 UTC runs normally.
- **Hook:** the sender still gets `202`. The delivery is recorded with
  `status: "quota_exceeded"`, and no app code runs.
  **Events over quota are recorded but not processed. Redeliver them from the
  sender after 00:00 UTC**: GitHub's *Redeliver*, or Stripe's *Resend*. A
  redelivery of a `quota_exceeded` delivery is accepted like a failed one. The
  hook answers `202` and not `429` because GitHub never redelivers on its own,
  so a `429` would lose the event just the same.
- **Browser request:** `429` with `Retry-After` set to the seconds until 00:00
  UTC.
- **Quota check fails:** if the check itself cannot run, nothing runs. The
  delivery or run is recorded as `failed` with `quota check unavailable`, and a
  browser request gets `503`.

At 80 % of any quota, the app gets one `app_worker_quota` alert and one
`app.alert` webhook per day. `pas worker status` shows today's usage against the
quotas, and `GET /v1/apps/:id/worker/usage?days=30` returns the history.

Above a platform-wide daily ceiling, the platform stops enabling app workers for
new apps until an admin reopens it. Apps already running are not affected.

## Operating it

**Enabling the worker is the app going live (#428).** Actions registered before
then are staged: only the owner, team, worker, hooks and scheduler can call them.
The enable promotes them all to live, and every later deploy registers new and
changed actions live. An app without a worker goes live by
`POST /v1/apps/:appId/tools/promote`, or by being listed in the public store,
which promotes it automatically (#658). See
[MCP app tools](./mcp-app-tools.md#staged-until-the-app-goes-live-428).

The owner commands use your `pas login` session.

`pas worker deploy` is the deploy path that does not need GitHub Actions (#406).
It runs `pnpm --dir worker build`, then uploads every `.js`/`.mjs` file under
`worker/dist` to `PUT /v1/apps/<app>/worker`. That route is owner-only and
applies the same checks as the workflow's keyless deploy: the admin flag, then
the bundle rules. The deploy history records it with repository
`session:<user id>`. It also records the commit and branch, but only when the
working tree is clean. Use `pas publish` to re-register `mcp.json` the same way.

```bash
pas worker deploy [--no-build]          # build worker/ and upload worker/dist/*.js with your session (#406)
pas worker status                       # enabled, today's usage vs quota, last deploy, schedules (and breaker state), recent invocations
pas worker logs --since 10m [--follow]  # PAS.log lines + invocation outcomes
pas worker rotate                       # new token + event key; the old pair works for 10 more minutes (a second rotate inside that window is refused)
pas schedule runs [--status failed]     # scheduled-action and worker-schedule runs
pas schedule run reconcile              # queue a worker schedule now (202)
pas hook list                           # each hook's URL, verifier, and whether its secret is set
pas hook deliveries github --status failed
pas secret set GITHUB_TOKEN             # hidden prompt; or: … | pas secret set NAME --stdin
```

Platform administrators can enable or disable a worker for a named
app. These existing CLI commands call the admin endpoint, so they require `pas login` with
an admin account; an ordinary app owner receives the server's authorization
error.

```bash
pas worker enable <appId>               # enable the app worker; clears an administrator stop
pas worker disable <appId>              # stop the app worker; owner cannot override this stop
```

The same data is available over HTTP (owner session):

- `PUT /v1/apps/:id/worker-enabled` with `{ "enabled": true }` explicitly enables
  the owner's worker (recent sign-in required); `{ "enabled": false }` stops it.
  No separate enable request is needed for a never-enabled app's first verified
  OIDC deployment. Historical disabled workers may require administrator review
  after migration 0125; the migration never treats a prior unexplained stop as
  permission to restart.
- `GET /v1/apps/:id/worker` returns the enabled flag, `last_deploy`, and
  `deploys`: the last 20 deploy attempts, newest first. Each has `id`,
  `repository`, `ref`, `sha`, `bundle_sha256`, `status` (`deployed`, `refused`
  or `failed`), `detail` and `created_at`; none of them is a credential. The
  response also has the last 20 `invocations` and the `schedules` with their
  breaker state.
- `GET /v1/apps/:id/worker/usage?days=30`
- `GET /v1/apps/:id/scheduled-runs`
- `GET /v1/apps/:id/hooks`
- `GET /v1/apps/:id/hook-deliveries`
- `GET /v1/apps/:id/visibility`: the declared mode and allowed roles
- `GET /v1/apps/:id/logs?category=worker`
- `GET /v1/apps/:id/logs?trace_id=<invocation id>`

### One invocation, end to end (#308)

Every invocation has an id, `<event id>:<attempt>`: the `id` of its
`app_worker_invocations` record. That id ties together:

- **Platform logs.** Workers Logs has two `[app-worker]` lines for it, one
  `invoke <app> <type> [<name>] <id>` and one `<id> <status> [<http status>] <ms>`.
- **Your worker's logs.** Every `pas.log` line and every `console` line or
  exception from that invocation has `traceId` = the id. Fetch them with
  `GET /v1/apps/:id/logs?trace_id=<id>`.
- **CPU.** After the invocation ends, the Tail Worker fills `child_cpu_ms`,
  `child_wall_ms` and `child_outcome` on the record (`ok`, `exception`,
  `exceededCpu`, …). `child_cpu_ms` is your worker's own `cpuTime`. It excludes
  module start-up, which the runtime does not report. Until the trace arrives,
  the three fields are `null`.

No route ever returns a secret value, the worker token or the event key.

## Recipe: keep a table in sync with GitHub

1. Run `pas secret set GITHUB_TOKEN` and paste a fine-grained token with read
   access.
2. Run `pas secret set GITHUB_WEBHOOK_SECRET`. Use the same value in the GitHub
   webhook settings, with Payload URL `https://api.proappstore.online/v1/apps/<app>/hooks/github`
   and content type `application/json`.
3. Write the manifest shown above: a worker-only `upsert_repo` action,
   `worker.secrets`, a `reconcile` schedule, and a `github` hook to the worker.
4. Add the worker with `pas create <app> --with-worker` for a new app. For an
   existing one, copy `worker/` from a new scaffold and add `- worker` to
   `pnpm-workspace.yaml`.

```ts
import { defineAppWorker, type PasClient } from '@proappstore/sdk/worker';

async function upsert(pas: PasClient, repos: { id: number; full_name: string }[]) {
  // Idempotent on the repo id: a redelivered event rewrites the same rows.
  await pas.actions.batch(repos.map((r) => ({ name: 'upsert_repo', params: { id: r.id, name: r.full_name } })));
}

export default defineAppWorker({
  async scheduled(event, pas) {
    const token = await pas.secrets.get('GITHUB_TOKEN');
    const res = await fetch('https://api.github.com/user/repos?per_page=100', {
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'my-app' },
    });
    if (!res.ok) throw new Error(`github ${res.status}`); // a failed run; 5 in a row disable the schedule
    const repos = (await res.json()) as { id: number; full_name: string }[];
    await upsert(pas, repos);
    await pas.log('info', 'reconciled', { count: repos.length, run: event.id });
  },
  async webhook(event, pas) {
    if (event.hook?.headers['x-github-event'] !== 'repository') return;
    const body = JSON.parse(new TextDecoder().decode(event.hook.body)) as { repository: { id: number; full_name: string } };
    await upsert(pas, [body.repository]);
  },
});
```

5. Push to `main`, then check the result:
   - `pas worker status` shows the deploy.
   - `pas schedule run reconcile` queues a first sync, and
     `pas schedule runs` shows it.
   - `pas hook deliveries github` shows GitHub's ping.

For a simple mapping, skip the worker: a hook can go straight to an action with
`"to": { "action": "upsert_repo", "params": { "id": "$.repository.id", "name": "$.repository.full_name" } }`.
The action then needs `"callers": ["hook"]`.


### Calendar event scheduling (#724)

An app that creates invitations declares `calendar.read` and `calendar.write` and
provides the same factual disclosure above. PAS shows a separate, initially
unchecked **Create and update calendar events** choice. Only personal selection
requests Google's `calendar.events` scope. Existing read-only apps, declaration
hashes and grants keep their previous access; a material declaration expansion
requires fresh app consent and a new resource grant. No Meet participant scope
is needed to generate a Meet link.

For a write authorization, `calendars` returns only calendars the person may
write, with `writable: true`; `grant` refuses a read-only calendar. Each event
write also verifies the calendar remains writable. Connectors never return
credentials to the app.

`event_upsert` accepts `grant_id`, a stable lowercase hexadecimal `event_id`
(32–128 characters), `operation_id` (1–128 letters, digits, `_` or `-`),
`summary` (1–200 characters), `starts_at` and `ends_at` (epoch milliseconds,
positive duration at most 24 hours), optional IANA `time_zone`, optional
`location` (at most 2000 characters), `attendees` (at most 20 distinct email
strings), explicit `send_updates: "all" | "none"`, and optional `create_meet`.
Use an event ID derived from the app, organization and interview, never a random
ID on retry. No description, candidate notes or attachment URLs are accepted.
The event is private and guests cannot invite others, modify it or see the other
guests. Google controls delivery and the recipient's calendar settings; a write
receipt is not proof that an invitation email was delivered.

PAS adds private ownership and payload markers. It refuses to modify an event
without the exact app/calendar ownership marker. An already identical desired
event is a no-op, so retrying a lost response does not resend invitations. A
changed event needs `expected_etag` from the preceding result; the provider
receives `If-Match`. Concurrent edits or changed operation payloads fail rather
than silently overwriting. On a timeout or duplicate-create response PAS reads
the same event ID and accepts only the matching result.

Google can advance an event's ETag while finishing Meet details or recording a
guest response. An app may also send `expected_event`, the complete desired
payload from its last successful write (the same fields accepted by
`event_upsert`). PAS reconciles a stale ETag only when that payload's fingerprint
matches its private provider marker and the current booking's controlled fields
still match. Changes to the title, time, location, guest addresses or privacy
settings remain conflicts. Guest responses are preserved and `If-Match` still
uses the freshly observed ETag, protecting against another edit during the write.
The app must load this prior payload from its own durable successful receipt;
passing the newly requested payload cannot establish the previous state.

`event_cancel` accepts the same grant/event/operation identifiers, explicit
`send_updates`, and `expected_etag`; it cancels that app-owned event. A repeat
cancellation does not send again. `event_status` reads an app-owned event under
the write capability. All three return `event_id`, `status`, `etag`, `html_link`,
`meet_link`, `conference_status`, `starts_at`, `ends_at`, and `attendees` with
`email` and `response_status`. A conference can be pending; creating a Meet
request does not prove its link is ready. `create_meet: false` does not remove an
existing conference. Apps keep a durable operation record, show uncertain
outcomes honestly, and use status/etag readback before retrying.
