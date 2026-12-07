---
description: "Compare ProAppStore's role systems and choose the appropriate authorization model for app developers, operators and users."
---

# Authorization Model — the three role systems and which to use

> **App requirements** for using these role systems correctly are clauses in the [Application Standard — Identity, sessions, and permissions](./standard/auth.md). This page defines the systems; the standard says what an app must do with them and how an audit checks it.

PAS has **three separate role vocabularies**. They were introduced at different
times for different purposes and their value sets *overlap* (`admin`, `owner`,
and `viewer` each appear in more than one, meaning different things). Using the
wrong one — or checking mere *membership* when a *role* is required — is what
produced the 2026-07 privilege-escalation bugs (#78, #79, #95). Read this before
adding any authorization check.

## Why three systems (and why we deliberately do NOT merge them)

The obvious instinct — "collapse everything into one role system" — is **wrong
here**, and it's worth understanding why, because the three answer three
genuinely different questions about three (often disjoint) sets of people.

It is the same separation every mature platform makes. Compare **GitHub**:

| GitHub | PAS equivalent | Governs |
|---|---|---|
| Your **account** (free / pro / staff) | **Platform role** (`user`/`creator`/`admin`) | Your standing with the platform company itself |
| Your **role on a repo** (read/triage/write/maintain/admin) | **Team role** (`viewer`…`owner`) | Whether you may build/operate *this app* |
| The **users of the app you built** (roles *your* app defines) | **App role** (`owner`/`member`/`moderator`/… + custom) | Roles *inside your app's* own product |

Concretely, for the **chess-academy** app:

- **Platform role** — is this person a ProAppStore admin? (Almost always just
  `user`/`creator`.) Nothing to do with chess.
- **Team role** — the *developers building chess-academy*: the creator
  (`owner`), a hired `developer`, a read-only `viewer` reviewer. They touch the
  repo, D1, and deploys.
- **App role** — the *coaches and students using chess-academy*: a coach is a
  `moderator`, a student is a `member`. They never see the repo; they exist only
  inside the app's own domain, and **the app author invents these roles** (custom
  strings are allowed).

These are usually **three different sets of people**. A student using the app
(app `member`) must never gain deploy rights (team `developer`); a hired
contractor who can deploy (team `developer`) is not automatically a platform
`admin`. Merging any two would force one of those wrong grants — you'd be
fighting the conflation forever. So we keep them separate, make the *names*
unmixable (typed `PlatformRole`/`TeamRole`/`AppRole`), and enforce the right one
per scope.

**What actually went wrong** in 2026-07 was never "three systems exist" — it was
(1) the three reuse the words `admin`/`owner`/`viewer`, and (2) some code checked
*membership* ("are you on the team?") where it needed a *role* ("are you an
owner?"). Both are fixed; the three scopes stay.

## The three systems

| System | Values (low → high) | Stored in | Answers |
|---|---|---|---|
| **Platform roles** | `user` · `creator` · `admin` | session JWT (`ADMIN_GITHUB_IDS`) | "What can this identity do on the platform?" (publish, admin endpoints) |
| **Team roles** | `viewer` · `po` · `developer` · `admin` · `owner` | `team_members` table | "What can this user do to *this app's* build/data/config?" |
| **App roles** | `owner` · `member` · `moderator` · `editor` · `viewer` (+ custom) | `app_roles` table | "What can this user do *inside the running app's* domain?" (RBAC the app itself uses) |

## Delegated invite administration is a separate grant, not a fourth role system

Multi-tenant apps can let an in-app administrator invite members without
making them part of the development team. This does not change any of the three
role systems above. Instead, the platform records two additional authorities:

- `app_invite_policies` maps an app data role (for example `org_admin`) to the
  specific app roles it may invite.
- `app_group_admin_grants` gives one user administration of one opaque group id
  within one app.

Both are required for delegated create; delegated list and revoke are limited
to the granted groups. App-team `developer`+ retains its historical app-wide
invite access. A group-admin grant never adds an `app_roles` row or
`team_members` row, and its `(app_id, group_id, user_id)` key prevents a grant
in one app from applying to another. See [Delegated, group-scoped
invites](./delegated-invites.md) for the SDK and management APIs.

### The collisions (read carefully)
- **`admin`** is BOTH a platform role AND a team role. They are unrelated: a
  team `admin` is not a platform `admin`.
- **`owner`** is the top **team** role and also an **app** role. The app-repo/data
  owner is the team `owner`; the creator resolves to team `owner`.
- **`viewer`** is the lowest **team** role and also an **app** role.

Because the words collide, a check that *looks* right can be enforcing the wrong
ladder. Always name which system you mean.

## Which check to use

### Platform-level actions (publish, admin-only endpoints)
Use the route's explicit platform policy. Admin-only routes use
`requireAdmin(c)` (`backend/src/lib/auth.ts`); platform roles come from the
signed session and cannot be forged. Do not use app/team role checks for
platform authority.

### App build/data/config actions (the common case)
Use **`requireAppAccess(c, appId, minRole)`** (`backend/src/lib/auth.ts`) — the
**one canonical, role-aware** team-role check. It resolves the caller's effective
team role (creator → `owner`, else `team_members.role`) and compares rank against
`minRole`. Examples: reading app data (`viewer`), writing (`developer`),
destructive/deploy/config (`owner`). Prefer `requireAppOwner(c, appId)` for
owner-only.

> **Never gate an app action on membership alone.** `GET /v1/apps` returns every
> app the caller is a team member of **at any role**. `(apps).some(a => a.id === appId)`
> is a *membership* test, not a *role* test — a read-only `viewer` passes it. This
> exact mistake was #78 (data-worker), #79 (agent-teams), and #95
> (`verifyAppOwnership` → MCP).

### App actions from a *separate worker* (can't call `requireAppAccess`)
Per-app workers (data-worker) and the agent-teams DO can't import the backend
helper. They authorize by asking the backend and reading the **`team_role`**
field that `GET /v1/apps` now returns per app, then comparing rank against the
minimum for the route (vendor the `TEAM_ROLES` ladder locally). Fail closed:
absent/unknown role → least privilege. See `packages/data-worker/src/index.ts`
(`authorize(c, minRole)`) and `packages/agent-teams/src/project-do.ts`
(`assertRole` / `minRoleFor`).

### In-app data actions (registered `mcp.json` tools)
Registered actions carry `auth.platform_roles` / `auth.app_roles` metadata,
enforced by `enforceActionAuth` (`backend/src/routes/actions.ts`). **Role
metadata is a coarse gate, not the whole model** — the tool SQL must *also* scope
rows to the caller (`:__user_id`, membership sub-queries). See
[App Actions and Data Access Security](./app-actions-security.md).

**Before any of that, the action must be live (#428).** A staged action is
registered but the app has not gone live. On the actions route it admits only
the app's team, using the `requireAppAccess(viewer)` test, which includes the
owner and platform admins. It refuses every other session, every app token and
anonymous callers. It is not a role: the app's own roles grant nothing on a
staged action. The worker, hooks and the scheduler reach actions by other paths
and are unaffected.

### The admin console (`operator_view.admin_access`)

The console's operator view ([Admin console](./admin-console.md)) is the one place where a
**team** role and an **app** role open the same door. That's deliberate, so here is exactly
how it works:

- **`requireOperatorAccess(c, appId)`** (`backend/src/lib/operator-audit-marks.ts`) first
  tries `requireAppOwner`: the creator, a team `owner`, or a platform admin. Only when that
  answers 403 ("not the owner") does it check the app's declared admin roles: an `app_roles`
  row whose role is in the stored contract's `admin_access.roles`. A 401 (signed out) or a
  404 (no such app) is passed straight through. Lesser team roles (`viewer` … `admin`) are
  **not** admitted on their team role. They need a declared app role, like anyone else.
- **`requireOperatorOwner(c, appId)`** is the owner-only version, for the audit trail and the
  platform-held users list. `admin_access` never opens those.
- **Admission is not authorization.** Each read and write runs a registered action through
  `enforceActionAuth`, so the admitted caller must also hold that action's `auth.app_roles`.
  This applies to the owner too.
- `admin_access.roles` can never be `member` or `public`. Both the contract validator and
  the security review refuse them. Role identity is the #272 rule below (user id, plus the
  login only for a GitHub session).
- Both gates are read per request: there is no cached grant. `GET /v1/me/administered-apps`
  uses the same rule to list the apps a user administers without owning or joining them.

### Private apps (`visibility: private`) — who may use the app at all

An app can declare itself private in `mcp.json` (#259):
`"visibility": { "mode": "private", "roles": ["viewer"] }`. This is a gate on the
**whole app**, in front of every check above. It mixes two of the three systems on
purpose, so it is spelled out here:

- **The app's team always passes**, in the sense of `requireAppAccess(c, appId,
  'viewer')`: the creator, **any** `team_members` row of the app (whatever its team
  role), or a platform admin — recognised by `ADMIN_GITHUB_IDS` as well as by the
  session's `admin` role, because a session issued to an app origin carries only
  `['user']` (#56). A team developer can deploy the app and run raw SQL
  against its data worker, so refusing them the app and its console would protect
  nothing and break the console.
- **Anyone else needs one of the declared app roles** (`app_roles`, 0–5 names),
  granted through the ordinary invite flow (`routes/invites.ts`). `member` can
  never be declared: every signed-in user can self-grant it (`ensure-member`),
  the same reason the operator gate refuses it.
- **Role identity.** An `app_roles` row matches the caller's user id. It matches
  the caller's `login` **only for a GitHub (`gh:`) session**, where the login is
  the GitHub-verified login that older, login-keyed grants were written against.
  A credential account's `login` is the display name typed at sign-up, and a
  Google session's is the profile name, so matching them would let anyone
  register an account named `gh:2` or `bob` and take over that holder's role.
  The same rule applies to every app-role check (#272, `lib/role-subject.ts`).
  Until #273 is on main, `lib/visibility.ts` carries its own copy of the rule
  (marked `TODO(#273)`); merge #273 first, then fold it.

`lib/visibility.ts` (`visibilityAllows`) is the single implementation; `GET
/v1/apps/:id/visibility/me` exposes it to the host and the MCP. Where it is
enforced:

| Surface | Enforcement |
|---|---|
| App origin (`/`, assets, `/__qa`), on the platform subdomain or a custom domain | host `visibility-gate.ts`, after `/.pas/auth/*` and before mediation, the edge cache and R2; signed-out navigation → the platform sign-in page `/.pas/auth/signin`; a refused navigation to an invite link `/join/<code>` → the platform invite page `/.pas/auth/join`; anything else 403; never edge-cached |
| Sign-in and invites | platform pages under `/.pas/auth/` (`auth-pages.ts`), which the gate lets through: `/signin` offers GitHub, Google, an emailed link (which also creates an account) and email + password — passkeys are a step-up after sign-in on this platform, not a first factor; `/join` redeems an invite as the session with a same-origin POST, scoped to this app (`POST /v1/invites/:code/redeem` with `{ appId }`), then returns to `/join/<code>` |
| `/.pas/api/*`, `/.pas/data/*`, and the secrets proxy (origin-only, reached through `/.pas/api`) | the same host gate (they are on the app origin) |
| `data-<app>.proappstore.online` | **not gated by the host.** Every SQL route on the data worker requires team `developer`+ (or the platform's internal token), a subset of who the app admits, and the worker also answers on its own custom domain, so a host check would cost every app a D1 read and protect nothing |
| Registered actions | `routes/actions.ts`: a public (`requires_auth: false`) action is refused at registration and at execution, and a console endpoint with `scope: "public"` is refused at creation; every session or app-token caller must pass `visibilityAllows` |
| Public storage `GET /v1/apps/:id/public/*` | `requireVisibleCaller`: no session 401, refused 403; served `private, no-store`, never `public, immutable`. The SDK's `storage.publicUrl()` returns the same-origin `/.pas/api/...` URL on a private app (host marker `<meta name="pas-visibility">`), so an `<img>` carries the session |
| Protected media `GET /v1/apps/:id/media/*` (#715) | **No session, no visibility gate: the signature is the credential.** The platform signs an `exp` + `sig` link only for the app's own worker (`PAS.storage.signUrl`, after the worker has verified the user), bound to the app, the object and a lifetime of at most one hour. Unsigned `401`; expired, tampered, cross-app or out-of-prefix `403`; served `private, no-store` with byte ranges. Objects live at `<app>/_protected/<path>`, written and deleted only by the app owner and reachable by no other route. A user removed from a private app keeps an already-issued link until it expires |
| Multipart uploads `/v1/apps/:id/storage-uploads*` (#716) | Every call needs a session that passes the visibility gate; `_public/` also needs the app owner at initiate, part and complete. Uploads are keyed `(app, caller, write id)`: another user's write id is a `404`, so nobody can add parts to, complete or abort someone else's upload. Private, `_userpub/` and `_public/` only; `_review/` and `_protected/` are refused. Total size is declared up front (max 200,000,000 bytes) and every part's size is fixed by it. A new file reserves one of the caller's 1,000 slots at initiate with a conditional insert, so two uploads racing for the last slot cannot both win; the reservation lapses on completion, abort or after 24 hours |
| Counters `GET/POST /v1/apps/:id/counters*` | reads `requireVisibleCaller`, writes `requireVisibleUser`; the SDK sends the session on reads when signed in |
| Per-user KV `/v1/apps/:id/kv*`, private storage `/v1/apps/:id/storage/*` and `/v1/apps/:id/files` | `requireVisibleUser` on every route, reads and deletes included (#276): a refused user gets 403 even on their own rows and files, so a private app's storage is not free storage for users it refuses |
| Rooms `GET /v1/apps/:id/rooms/:room` | refused callers' sockets close `4401 app_private` before the room. Then the room's own rule (#351, ADR-010): `user:<uid>` admits only that user, and a room under a `mcp.json` `rooms` pattern admits only users its authorize action (run as them) returns a row for; others close `4401 room_forbidden`. The room re-runs both on its open sockets every 60 s (a Durable Object alarm, #276) and closes refused ones the same way; a failed lookup closes nothing and is retried on the next tick. Publishing (`PAS.rooms.publish`) is the app worker's only, into its own app's rooms, through the Durable Object binding: no browser can send a server event |
| Push and notify-user `/v1/notifications/*` | `subscribe` 404s an app that does not exist and runs `requireVisible` (#325); `notify-user` runs `requireVisible` on the caller, whatever subscription or `member` row they hold. Every send (creator broadcast `send`, `notify-user` push, `send-internal`) re-checks each recipient **at send time** with `visibleUserCondition` — `visibilityAllows` as one SQL condition over the stored user id (admins by `ADMIN_GITHUB_IDS` only) — so a revoked role or a public→private flip stops delivery from then on; a notify-user email to a refused recipient is skipped as `not_member`. Public apps are unchanged |
| Credential password reset `POST /v1/auth/credentials/reset-password` | the provisioning request stores its validated `appId` as `credential_app_id` (#326). An app's `can_reset_student_credential_password` policy may reset only a credential account carrying that same app ID; an unrelated app's permissive policy cannot claim it. Unbound legacy accounts remain recoverable only by their provisioning adult (`created_by`) or a platform admin; an admin can recover any credential account |
| Admin publish `POST /api/publish-app` | a browser/CLI session must be a GitHub identity with an immutable `gh:<numeric id>` UID; existing apps compare that UID exactly to `apps.creator_id` (#327). The display/login claim is only the verified GitHub collaborator name, never ownership authority. Google, credential, malformed-GitHub and login-only legacy sessions are refused. A sibling service presenting `INTERNAL_TOKEN` is a separate already-owner-gated path and supplies only its collaborator login |
| Tool list / per-app MCP | `GET /v1/apps/:id/tools` refuses non-allowed callers; `mcp.proappstore.online/mcp/apps/<id>` refuses the session with 403 |
| Storefront | private apps are absent from `/v1/storefront/apps` and 404 on `/v1/storefront/apps/:id`; the admin publish step never writes a private app to the public `registry.json`, and removes its entry on a republish after it went private |

System identities (`system:schedule`, and the `system:worker` / `system:hook`
callers #251 adds) never pass through the gate: the scheduler forwards to the data
worker directly. A lookup that fails is a 503, never an allow.

**Cost.** On an app origin the visibility mode is read in the route lookup itself
(`host.ts` LEFT JOINs `app_visibility`), so a public app pays no extra D1 read and
no backend call; the `data-<app>` hostname is not gated, so it pays nothing either.
A private app asks the backend (`visibility/me`), and the host remembers the answer
per isolate, keyed by SHA-256(session) + app: an **allow** for 30 s, a **refusal**
(refused, or a session the backend rejects) for 5 s, so a refused or bogus session
costs one backend call per 5 s rather than one per request. A failed lookup is not
cached.

The backend routes that also serve anonymous callers of public apps — public
storage, counter reads and writes, room upgrades — and per-user KV and private
storage read the app's mode from a
per-isolate cache (`getAppVisibilityCached`, 30 s; registering a manifest forgets
the app in that isolate). **Failure mode:** on a D1 error the last known mode is
used, so a D1 blip neither breaks a public app's images nor opens a private app's;
with nothing known (a cold isolate) the request is a **503** — a private app's
files are never served on a guess, so during an outage a cold isolate refuses
public apps' files too. `visibility/me`, actions and the storefront read live.
The room re-check reads live too, once per occupied room per 60 s (and once per
distinct user on a private app).

**Propagation bounds.**

| Change | Takes effect |
|---|---|
| Public → private (new manifest registered) | App origin, `visibility/me`, actions and the tool list: the next request. Public storage, counters and room upgrades: up to 30 s per backend isolate (the mode cache). Nothing on a private app is edge-cached, and a public response cached before the flip is never served because the gate runs before the cache. The MCP may still open an app-scoped session and list the app's tool names and params for up to 10 s (`PUBLIC_APP_TTL_MS`, `TOOL_CACHE_TTL_MS`), but every call is re-checked by the backend. |
| Role revoked, team member removed | Backend routes: the next request. App origin: up to 30 s per host isolate (the allow cache). Open room sockets: closed `4401 app_private` within 60 s (the room's re-check). |
| Role granted, team member added | Backend routes: the next request. App origin: up to 5 s per host isolate (the refusal cache) — at once in the isolate that redeemed it, when it came through the platform invite page. |
| Private → public | App origin and live routes: the next request. Public storage, counters and room upgrades: up to 30 s per backend isolate. |
| Any flip, for an open room socket | Within 60 s (the room's re-check, which reads D1 live). A flip to public closes nothing. |

The KB host reads D1 visibility before serving any app page, asset, custom 404
or conditional response. Private KBs return 404 to browser callers (this origin
has no app session cookie). Platform test-result harvests present INTERNAL_TOKEN;
private responses use `private, no-store`. Lookup failures return an uncacheable
503. Official platform documentation remains public. Public KB responses may
remain in browser caches for their existing TTL after a visibility flip.

**Not covered:**

- **The storefront static site** builds from `registry.json` in
  `proappstore-online/proappstore`. A private app's first publish is kept out of it
  (MCP `publish_app` sends the repo's declared visibility, and the admin registry
  step reads the repo's `mcp.json` when nothing has registered yet), but an app
  published *before* it declared itself private keeps its card until it is
  republished or the storefront build filters private apps. Tracked in
  proappstore-online/proappstore#3.
- **The data worker** (`data-<app>.proappstore.online` and its `workers.dev` URL).
  Its raw-SQL path requires team `developer` or above, and every team member passes
  this gate anyway, so it admits no one the gate would refuse.

### App workers: `system:worker`, `system:hook` and caller grants

An app worker ([App workers](./app-workers.md), ADR-009) and an inbound hook act
on an app with no user behind them. They run with platform identities that are
**not roles**:

- **`system:worker`** is the identity of a schedule or hook event in the app
  worker. **`system:hook`** is the identity of a hook delivered straight to an
  action.
  - Neither holds any platform or app role, so a role-gated action never runs
    for them (`lib/role-invariants.test.ts`).
  - An authenticated statement without `:__user_id` must declare
    `auth.caller_unscoped` with a reason. For these identities `:__user_id`
    binds to the literal system id, never a person.
  - **Unscoped is denied by default for users (#426).** An unscoped action a
    signed-in user can reach (`callers` includes `"user"`, no app or platform
    role, not scheduled) needs a reviewed `approved_unscoped` entry in mcp.json
    and may never return personal-data columns or `*`. A worker-only or
    hook-only unscoped action is unreachable for users, so it needs neither;
    `callers` is the way to keep a system write unscoped without approval.
    See [PAS-DATA-012](./standard/data.md#pas-data-012).
- **`callers`** on each action is who may invoke it at all: `"user"`,
  `"worker"`, `"hook"`. The default is `["user"]`. An action that lacks
  `"user"` is refused on the HTTP actions route and hidden from MCP, so a
  system-only write is unreachable for a signed-in user.
- **Every `PAS` call is authorized by the app and the per-app worker token,**
  with no exceptions.
  - The app comes from the binding's platform-set `props`. The token is a
    required factor, verified against its hash.
  - Then a per-invocation budget of 200 calls applies, counted in D1.
  - Rotation (`pas worker rotate`) keeps the old token valid for 10 minutes.
- **Caller grants (`http` events, #260).** For a signed-in user's request to
  `/.pas/worker/*`, the platform mints a 30-second grant.
  - **What it is:** an HMAC under a key derived from `SESSION_SIGNING_KEY`. It
    covers the app, the grant id, **the envelope it was minted for (`event_id`,
    `attempt`)**, the user, the roles and the expiry. It travels inside the
    signed event envelope.
  - **Bound to its request (#318).** A call may use the grant only with
    `ctx.invocation` equal to the grant's own `<event_id>:<attempt>`. That
    invocation must still be `running`, and the call is counted against its
    200-call budget. A grant the worker keeps (in module state, say) therefore
    cannot act as its user from a schedule, a hook, another user's request,
    another attempt of the same event, or after its own request has finished or
    timed out. Re-pointing it at another invocation would need a new
    signature, which the worker has no key to make.
  - **What it lets the worker do:** run actions **as that user**, with the
    user's `:__user_id`, the user's role gates and the role-gated audit
    entry. Only actions whose `callers` include `"user"` can run this way, and
    step-up actions are refused.
  - **What fails:** a grant for another app, for another invocation, for an
    invocation that is no longer running, or an expired one, is `Unauthorized`
    and spends no budget.
- **Private apps** gate `/.pas/worker/*` like every other app path. The worker
  itself is never reachable from the Internet.

## Trust boundaries that are NOT roles

- **`INTERNAL_TOKEN`** proves "a trusted *platform worker* is calling"
  (worker-to-worker). It does **not** prove *which app* — so it must never be the
  sole gate where the real caller is per-app CI or an app origin (that was #57,
  kb-host ingest). App-scope those with GitHub OIDC (the `repository` claim →
  app slug), as the data-worker/QA/R2 deploy paths do.
- **GitHub OIDC** (`repository == proappstore-online/<appId>`, `ref == main`) is
  the keyless, app-scoped identity for CI-initiated writes (tool registration,
  KB ingest, R2 creds, app-worker bundle upload).
- **The app-worker token and event key** (`PAS_WORKER_TOKEN`, `PAS_EVENT_KEY`)
  prove "this is app X's worker" and "this event came from the platform". They
  are per app, minted by the platform, sealed at rest, and never returned by
  any route.
- **Keyless e2e sessions** (#146): a workflow can also exchange its OIDC token
  for a *user* session — `POST /v1/auth/exchange/oidc` — but only through an
  explicit grant a platform admin creates (`POST /v1/admin/oidc-session-grants`:
  repository, optional workflow, ref → e2e account). The session lasts four
  hours, carries `via: 'oidc-e2e'`, has roles `user` + `creator` and never
  `admin`. The grant, not the workflow, is the authority; revoke it and the
  next run gets 403. This is the last stored credential removed from CI: no
  PAT, no device-flow token in a repo secret.
- **Managed test principals** (#432): the hardened form of the above. An admin creates a
  principal (`POST /v1/admin/test-principals` → user `test:<slug>`, no provider login, so it
  cannot sign in interactively) and binds it with `POST /v1/admin/oidc-session-grants`
  `{principal_id, repository, workflow, expires_at, [environment, ref, session_ttl_seconds, scope]}`.
  A principal grant *must* name a workflow and an expiry; the token must carry a `jti` and can be
  exchanged once (`oidc_session_replays`); the principal must be `active`; the session is `via:
  'oidc-test-principal'`, roles `['user']` unless `scope: 'creator'`, never admin, TTL default 1h
  (max 4h). Disabling a principal revokes all of its grants. Lifecycle is audited, secret-free, in
  `test_principal_events` (`GET /v1/admin/test-principal-events`). **Migration from #146:** grants
  without `principal_id` keep working unchanged; move a consumer by creating a principal and a
  new grant, switching the workflow's `exchange/oidc` call (same endpoint, same audience), then
  revoking the old grant. Console UI: the test-principals panel in the admin view of
  `proappstore-online/console` (`TestPrincipalsPanel`, `bfc779d`).

  **Lifecycle API (#434)**, platform admins only (401 unauthenticated, 403 non-admin, 404 unknown id,
  422 invalid input, 409 state conflict): `GET /v1/admin/test-principals` (`?status=&limit=&cursor=`),
  `GET …/:id` (principal plus only its own grants), `PATCH …/:id` (`description` only; slug, user id
  and status are immutable here), `POST …/:id/disable` (deactivate; revokes all live grants and lists
  them in the audit event) and `…/enable` (restores the principal, never its revoked grants),
  `GET|POST /v1/admin/oidc-session-grants`, `GET …/:id`, `DELETE …/:id` (revoke). Lists page with
  `limit` (1–100) and an opaque `next_cursor`. Every mutation accepts an optional `reason` and records
  actor, time, `X-Request-Id` (else `CF-Ray`, else generated) and before/after metadata in
  `test_principal_events`, which migration 0114 makes append-only by trigger. Nothing is deleted;
  revoke/deactivate is the lifecycle.
  **Rollback:** the API is additive. Drop triggers `trg_test_principal_events_no_update`/`_no_delete`
  and the 0114 indexes to undo the schema; added columns are nullable and safe to leave. Legacy #146
  grants have NULL principal bindings and are untouched by either migration.

- **Host context (`X-PAS-App`, `X-PAS-Host`)** (#315) is the host worker's word
  about which app origin (and which app hostname) a request came from. It is not
  an identity, and it authorizes nothing on its own: it is an *input* to checks
  that must not take the page's word. Those checks are:
  - the secret proxy's app binding (#80);
  - passkey relying parties (#230);
  - app action step-up audience checks (#331).
  - the app-worker browser route (#260);
  - usage attribution (#58);
  - `source = 'mediated'` on logs;
  - the operator view's refusal of app pages (#300).

  It is true only because of where it can arrive:
  - **Direct callers cannot send it.** `api.proappstore.online` has its own route
    to `proappstore-api`, so direct traffic never passes the host. The backend's
    default `fetch` export removes both headers before any route runs. That
    covers the public route, every other service binding, and `SELF`.
  - **Only the host can.** The host reaches the backend through its `API` service
    binding to the **`HostApi`** entrypoint (`packages/host/wrangler.toml`).
    Nothing on the Internet can address a named entrypoint, so this is the one
    path on which the headers survive. The host itself deletes any client copy
    before it sets them (`platform-mediation.ts`, `index.ts`).
  - **No `workers.dev` URL.** The backend has none (`workers_dev = false`).

  Never give another worker a binding to `HostApi`, and never read these headers
  through a path that bypasses the default export. Absence means "not from an app
  origin": logs accept it as unverified, the secret proxy refuses it. The
  regression suite is `packages/runtime-tests/test/backend/host-context.test.ts`.
  Each consumer is tested twice: forged on a direct call, and sent by the host.

- **Console passkey relying party** (#244, #334, #698). A direct passkey call (no
  host context) with `Origin: https://console.proappstore.online` or
  `Origin: https://proappstore.online` (the `/app/` mirror) uses the Console
  relying party. Since #699 its credentials share the RP id `proappstore.online`
  with every app on the platform zone, and its step-up audience is
  `proappstore.online`. That `Origin` check is only as strong as
  WebAuthn's own origin and rpIdHash checks (see the
  [session model](./auth-session-model.md)), so it selects the ceremony and
  authorizes nothing by itself. Console-gated step-ups require `step_up_rp_id` to
  equal `proappstore.online`; a step-up minted before #698 (audience
  `console.proappstore.online`) no longer counts, and a passkey registered then
  is not offered, so the owner sets up a new one. `lib/relying-party.ts` is the
  one place that picks a relying party, for the passkey routes and for the
  `step_up` audience of app actions; it keeps the credential RP id and the
  step-up audience apart, so an app step-up never carries the Console's
  audience and a Console step-up never carries an app's.

## Rule of thumb

1. Platform capability? → its explicit platform policy (`requireAdmin` for
   admin-only routes).
2. Something about an app's build/data/config? → `requireAppAccess(minRole)` (or
   `team_role` rank in a separate worker). **Membership is never enough.**
3. Something the running app enforces on its own users? → app roles + row-scoping SQL.
   The admin console is this case too: `admin_access` admits app roles, and the actions do
   the enforcing.
4. Worker-to-worker? → `INTERNAL_TOKEN`. CI-to-platform? → GitHub OIDC. Neither is a role.

When unsure, pick the **higher** bar and fail closed. Names collide — comment
which system your check belongs to.
