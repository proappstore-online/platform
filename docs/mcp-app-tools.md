---
description: "Expose registered app actions through MCP with declared parameters, authentication rules, row scoping and public-query controls."
---

# MCP app tools and auth

> **App requirements** for registered actions — explicit auth metadata, declared parameters, row scoping, batch atomicity, public queries — are clauses in the [Application Standard — Data, actions, and Workers](./standard/data.md); MCP-specific expectations are [PAS-STACK-023](./standard/stack.md#pas-stack-023). This page is the mechanism those clauses cite.

ProAppStore is **AI-first**: every app you publish can expose its own tools to
the platform's remote MCP server, so an external AI (Claude Code, Cursor, the
Anthropic API, …) can call your app's data operations directly — list rows,
create records, run a query — the same way the UI does.

This is the per-app counterpart to the [agent-customization](./agent-customization)
story: agents *build* your app, and MCP makes the finished app *callable*.

## Connect a general PAS client

The general endpoint is `https://mcp.proappstore.online/mcp`, with a live catalogue of platform tools
for app discovery, source editing, provisioning, deployment, QA, ownership, admin
authoring and Agent Teams. It is not limited to provisioning. For one app's data
actions, use `/mcp/apps/<app_id>` or the shared discovery/call pair below.

Platform admins can also inspect, create and revoke workflow-scoped CI test-session
grants with `list_oidc_session_grants`, `create_oidc_session_grant` and
`revoke_oidc_session_grant`. Preview mutations first. This narrow admin operation
does not promote the connection to a general admin session. See
[keyless e2e sessions](publishing-flow.md#keyless-e2e-sessions) and the
[current delivery roadmap](platform-roadmap.md).

```bash
codex mcp add proappstore --url https://mcp.proappstore.online/mcp
codex mcp login proappstore
```

Complete OAuth in the browser, choosing the intended GitHub or Google account.
Verify `whoami`, then `list_apps` and `list_templates`. Every tool uses the
connection's identity. Never copy session tokens into chat or tool arguments.

An MCP connection does not itself add a plugin to the `@` picker. Install and
enable the general ProAppStore plugin separately for a plugin mention. User-level
Codex configuration works across projects; project configuration is folder-scoped.
Restart the host/open a new session after installing a plugin or refreshing tools.
If the server reports sign-in required, run `codex mcp login proappstore` again.

### OAuth and HTTP guarantees

The official SDK serves stateless Streamable HTTP: each request verifies its
OAuth credential and resource binding; transport session IDs never select an
account. Browser origins are allowlisted with `MCP_ALLOWED_ORIGINS`. GET on the
transport returns 405 because there is no standalone server event stream.

OAuth discovery advertises PKCE S256, issuer-bound callbacks, trusted HTTPS client
metadata (CIMD), dynamic registration, refresh and RFC 7009 `/revoke`. CIMD hosts
are controlled by `OAUTH_CIMD_HOSTS`; other clients use dynamic registration.
Redirects are validated, with HTTP allowed only for native loopback callbacks.

SQLite-backed `OAuthState` serializes code redemption, rotation and revocation.
Legacy KV entries are read without extending their TTLs; durable tombstones stop
spent records from reappearing. Migration fallback ends after 90 days. Access
credentials last 24 hours; rotating refresh uses a 90-day inactivity window.
Retries within 30 seconds receive the same successor pair, while later reuse
revokes the family. App-scoped grants remain revocable through app MCP settings;
clients can use `/revoke`. OAuth responses use `Cache-Control: no-store`.

Read/write/destructive annotations are published on every tool. App actions use
their manifest operation, not their name. Tool failures carry `isError: true`.

## Current implementation

```
your app repo                 platform backend              platform MCP server
┌───────────────┐  publish    ┌──────────────┐ GET /v1/apps/ ┌────────────────────┐
│  mcp.json     ├────────────►│  app_tools   ├──:id/tools───►│ mcp.proappstore    │
│  (manifest)   │  registers  │  (D1 table)  │               │ .online/mcp/apps/<app_id> │
└───────────────┘             └──────────────┘               └──────────┬─────────┘
                                                                        │ <tool_name>
                                          data-<app>.proappstore ◄──────┘  (actions → D1)
```

1. Your app declares tools in an **`mcp.json`** manifest at the repo root.
2. On publish, those tools are registered to the backend `app_tools` table.
3. The platform MCP server exposes an app's tools on that app's own endpoint,
   `/mcp/apps/<app_id>`, under their manifest names — all of them for a small
   manifest, a resident core plus discovery for a large one (see
   [Large manifests](#large-manifests-progressive-disclosure)). The shared
   `/mcp` endpoint does not register app tools. It offers
   `list_app_tools(app_id)`, `call_app_tool(app_id, tool, params)` and
   `get_app_instructions(app_id)` to reach any app's tools and its own
   instructions without loading them all.
4. When called, the MCP server sends the request to the platform action
   executor (`/v1/apps/:appId/actions/:name`) with the caller's session. The
   platform validates auth, checks role metadata, injects magic params, and
   forwards prepared SQL to your app's data worker
   (`data-<app>.proappstore.online`).

Apps do **not** need to implement their own MCP server for normal D1-backed app
actions. The app-owned surface is the `mcp.json` action manifest. A local MCP
server can still be useful as a development bridge, but the platform MCP server
is the canonical integration point.

The same registered manifest is also the migration target for browser app data:
PAS exposes `POST /v1/apps/:appId/actions/:name`, and the SDK exposes
`app.actions.call(name, params)`. Browser calls are authenticated, prepared by
the platform, checked against declared roles, and then forwarded to the app data
worker. That replaces ad hoc browser raw SQL for user-specific or role-specific
reads and writes.

## Authentication model

Most app-data tools should be authenticated. In the current production manifest
format, authenticated app-data auth is represented by:

```json
{ "requires_auth": true }
```

When an authenticated MCP connection calls a tool, the platform MCP server
forwards the call to the platform action executor
(`/v1/apps/:appId/actions/:name`) with the caller's PAS session token and user
id. The executor injects magic placeholders such as `:__user_id`, `:__now`, and
`:__uuid`, then forwards the prepared, role-checked SQL to the app's data worker
over the trusted `X-Internal-Token` path — so the call runs for any
authenticated user, not just the app's owner. (The caller's bearer token is
forwarded too, for compatibility with un-redeployed data workers, but the data
worker authorizes the executor via the internal token.)

For app tools, authentication answers "who is this user?" Authorization still
belongs in the tool SQL or the app's data model. Scope reads and writes with
`:__user_id` and app-specific permission checks, for example:

```sql
WHERE EXISTS (
  SELECT 1 FROM memberships
  WHERE org_id = :org_id
    AND user_id = :__user_id
    AND role = 'manager'
)
```

This pattern prevents a caller from passing someone else's `org_id` and reading
or mutating data they do not manage.

## Roles and permissions

PAS provides reusable roles through the SDK (`app.roles`). Those roles are the
right abstraction for coarse permission gates such as owner, moderator, editor,
viewer, manager, or custom app roles.

> These are **app roles** — one of PAS's three distinct role scopes (platform /
> team / app). App roles govern *your app's own users*; they are separate from
> team roles (who may build/deploy the app) and platform roles (ProAppStore
> standing). Understand why — and which check to use — in the
> [Authorization Model](./authorization-model.md).

The `auth.platform_roles` and `auth.app_roles` fields are enforced by the
shared platform action executor used by both browser SDK calls and MCP app
tools. In all cases, keep row-level checks in SQL:

- Use `:__user_id` in SQL and check app-domain membership tables, such as an
  `org_id` membership row.
- Use app data that mirrors PAS roles if the tool needs role-specific access.
- Keep all tools that touch user or app data marked with `requires_auth: true`.

Add explicit auth metadata to gate a tool by role, for example:

```json
{
  "auth": {
    "required": true,
    "platform_roles": ["creator"],
    "app_roles": ["manager"]
  }
}
```

That metadata is not a substitute for row-level checks. A user can have a
`manager` role somewhere and still not manage the specific organisation named
by `:org_id`. Use role metadata for early rejection and better UX; use SQL
scoping for the final data permission check.

### Declared roles (`roles`)

An app can declare its roles at the top level of `mcp.json` (#695):

```json
"roles": [
  { "id": "ops", "label": "Operations", "description": "Dispatch and trip support" },
  { "id": "ops_pii", "label": "Rider details", "description": "Sees rider phone numbers", "requires": ["ops"] }
]
```

- `id` matches `^[a-z][a-z0-9_-]{0,49}$` (the same rule as a grant), is unique,
  and is never `owner` or `member`, which the platform manages. `label` is
  required (at most 80 characters); `description` is optional (at most 500).
- `requires` names other declared roles a holder must also hold. It may not
  form a cycle.
- When `roles` is declared, every role the manifest gates on must be one of
  them: each action's `auth.app_roles` (the platform's `member` is always
  allowed there), the operator view's `admin_access.roles` and
  `audit.app_roles`, and `storage.review_roles` (below). A typo fails
  registration with a message naming the action or field, instead of locking
  everyone out.

What declaring them changes:

- **The owner holds every declared role.** The app's creator, or a team member
  with the `owner` team role, passes every gate on a declared role: actions
  (and so the operator view), `GET /v1/apps/:appId/roles/check/:role`,
  `GET /v1/apps/:appId/roles/me`, the operator audit trail, review documents
  (`_review/` uploads, including evidence opened from the operator view) and a
  private app's `visibility.roles` (#696), without being granted it. Only declared roles are implied; a platform admin holds none
  through admin standing. The success audit records the role with
  `role_via_owner` set when ownership, not a grant, supplied it (a role the
  owner was also granted is recorded as the grant).
- **`requires` is enforced on grants.** `POST /v1/apps/:appId/roles` also
  grants the declared roles the role requires, transitively (`requiredRoles`
  in the response). `DELETE /v1/apps/:appId/roles` also revokes the declared
  roles that require it (`dependentRoles`).
- **The Console can list them.** `GET /v1/apps/:appId/roles/declared` returns
  `{ roles: [{ id, label, description, requires }] }` in declared order to any
  team member.

The declaration is replaced with the manifest on every deploy: a manifest
without `roles` clears it, the owner then holds only what they were granted,
and role names are free strings again. Grants in `app_roles` are never touched
by a deploy.

### Review roles (`storage`)

The app roles whose holders may read and delete other users' review uploads
(`app.storage.uploadForReview`, see the SDK overview) can be declared in
`mcp.json` instead of being set at runtime (#696):

```json
"storage": { "review_roles": ["ops"] }
```

- `review_roles` follows the rules of `PUT /v1/apps/:appId/storage-config`: at
  most 10 app role names, never `member`. When the app declares `roles`, each
  must be a declared role. A violation fails registration.
- Registration writes the list to the app's storage config. From then on the
  manifest is the source of truth: `PUT /v1/apps/:appId/storage-config` refuses a
  different `review_roles` with `409` (re-sending the same list is accepted as a
  no-op), while `review_retention_days` stays editable there.
  `GET /v1/apps/:appId/storage-config` reports `review_roles_from_manifest: true`.
- A manifest without `storage` leaves an app that never declared it exactly as it
  was. For an app that did, it hands the list back to the team as it stands, and
  `PUT storage-config` can change it again; `DELETE /v1/apps/:appId/tools` does
  the same.

## The `mcp.json` manifest

```json
{
  "tools": [
    {
      "name": "list_items",
      "description": "List the signed-in user's items, newest first",
      "operation": "query",
      "sql": "SELECT id, title, created_at FROM items WHERE user_id = :__user_id ORDER BY created_at DESC LIMIT :limit",
      "params": { "limit": { "type": "integer", "default": 50, "max": 200, "optional": true } },
      "requires_auth": true
    },
    {
      "name": "create_item",
      "description": "Create an item for the signed-in user",
      "operation": "execute",
      "sql": "INSERT INTO items (id, user_id, title, created_at) VALUES (:__uuid, :__user_id, :title, :__now)",
      "params": { "title": { "type": "string" } },
      "requires_auth": true
    },
    {
      "name": "create_project_with_membership",
      "description": "Create a project and add the signed-in user as owner",
      "operation": "batch",
      "statements": [
        "INSERT INTO projects (id, name, owner_id, created_at) VALUES (:id, :name, :__user_id, :__now)",
        "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (:id, :__user_id, 'owner', :__now)"
      ],
      "params": { "id": { "type": "string" }, "name": { "type": "string" } },
      "requires_auth": true
    }
  ]
}
```

Each tool is either one parameterized SQL statement or an atomic write batch
against your app's own D1 tables.

| Field | Meaning |
|-------|---------|
| `name` | lowercase `a-z0-9_`. Exposed under this name on `/mcp/apps/<app_id>`. |
| `description` | what the tool does (the model reads this to decide when to call it). |
| `operation` | `query` → a single `SELECT` (returns rows). `execute` → a single `INSERT`/`UPDATE`/`DELETE`. `batch` → multiple write statements in one D1 transaction. `verify` → a `SELECT` whose rows are checked by a platform-vetted verifier, then optional writes bound to the verdict (see [Verify actions](#verify-actions)). `worker` → no SQL: the platform calls the app's own worker route as the caller (see [Worker actions](#worker-actions)). |
| `sql` | required for `query` and `execute`. Bind values with `:name` placeholders; **no semicolons**, one statement only. |
| `statements` | required for `batch`, max 25 statements. Batch tools use `statements`, not `sql`; each member is validated like an `execute` statement. Optional on `verify` (the writes that run after verification, same limits). |
| `verifier` | required for `verify`: the id of the platform verifier that runs on the rows of `sql`. Currently `chess.replay`. |
| `params` | declared inputs: `{ "name": { "type", "description?", "optional?", "default?", "max?" } }`. Types: `string`, `integer`, `number`, `boolean`. |
| `requires_auth` | explicit `true` or `false`. `true` requires a session token. `false` is allowed only for constrained public `query` tools. SQL using `:__user_id` must require auth. |
| `cache_ttl` | optional integer, 1–300 seconds, **public `query` tools only**. The platform caches a `200` response at the edge for this long, keyed by the prepared statement and params, and serves it with `Cache-Control: public, max-age=<ttl>`. Registration rejects it on any tool that requires auth. See [Public actions: rate limit and cache](#public-actions-rate-limit-and-cache). |
| `schedule` | optional platform schedule for an `execute` or `batch` action: `{ "cron": "*/15 * * * *", "params": { ... } }`. See [Scheduled actions](#scheduled-actions). |
| `callers` | optional, who may invoke the action: any of `"user"`, `"worker"`, `"hook"`, `"billing"`; default `["user"]`. `"billing"` (#507) is the action the platform's own checkout runs to decide who may buy; it must be the only caller. See [App billing](./app-billing.md). An action without `"user"` is refused over HTTP and hidden from MCP — only the app worker or an inbound hook can run it. See [App workers](./app-workers.md#callers-per-action). |
| `owner_ui_only` | optional boolean (#500), default `false`. `true` means only the signed-in owner in the app's own UI may run the action: MCP does not list it, and a call the MCP server makes for an assistant is refused with a 403. Use it for actions that post, delete or lock records, where an assistant proposing is fine but acting is not. The app's own UI, personal app tokens and the app worker are unaffected. Not allowed on a public action (`requires_auth: false`) or a scheduled one. Registration warns about an action named like a post, delete, lock, lodge, approve, void, finalise or purge that an assistant can still run. |
| `core` | optional boolean. On a large manifest (see below) `core: true` keeps this tool pre-loaded on the app's MCP session instead of deferring it to discovery. Ignored on a small manifest, where everything is pre-loaded anyway. |

Use `requires_auth: true` for writes and user-scoped reads. Deliberately public
read-only queries can use `requires_auth: false`, but registration constrains
them: they must be `query` tools, must not reference `:__user_id`, must not
declare roles, and must include a literal `LIMIT 500` or lower.

### Permissions (`permissions`)

A top-level `"permissions": [{ "id": "microphone", "reason": "Record voice notes" }]`
declares the browser permissions the app asks for, shown on its storefront
listing (#437). Ids, rules and detection: [App permissions](./app-permissions.md).

### Public actions: rate limit and cache

Any caller can reach a public action, so the platform bounds what one caller can
cost the app's D1 and the platform's (#211):

- **Rate limit.** Anonymous calls to `POST /v1/apps/:appId/actions/:name` are
  limited to **120 per 60 seconds per (app, client IP)**. The next call returns
  `429` with `Retry-After: 60`, before any database read. A call carrying a valid
  session is not limited. A bearer that does not verify counts as anonymous.
  Platform service-binding calls (the host's tenant-meta lookup) are exempt.
- **Cache.** Without `cache_ttl`, every response is `Cache-Control: no-store`.
  With it, identical params within the TTL are answered from the edge cache
  without a data-worker request. Only `200` responses are stored. Cached rows
  can be up to `cache_ttl` seconds stale, so declare it only on data that may be.

### Magic placeholders

These are injected by the platform — **do not** declare them in `params`:

| Placeholder | Resolves to |
|-------------|-------------|
| `:__user_id` | the calling user's id (forces `requires_auth: true`). Scope per-user rows with `WHERE user_id = :__user_id`. |
| `:__user_is_child` | `1` when the calling account is a child account, else `0`; next to `:__user_id`, for an authenticated action only. Read from the account record, never from the request (a client-supplied `__user_is_child` is ignored). Refuse a child in the SQL that enforces it: `INSERT … SELECT … WHERE :__user_is_child = 0`. The SDK shows the same fact as `useAuth().user.isChild`; gate the UI on it, enforce here. A public (`requires_auth: false`) query cannot reference it. |
| `:__now` | current time, ms since epoch. |
| `:__uuid` | a fresh UUID at every occurrence (use for inserting primary keys that need not match anything else). |
| `:__call_uuid` | one UUID per action call, the same value at every occurrence and in every statement of a batch. Use it for an id that must correlate rows written by one call (a row and its linked notification). |
| `:__verify_<output>` | on a `verify` tool's `statements` only: an output of the verifier (`:__verify_over`, `:__verify_result`, …). Never accepted from the client. |

## Validation rules (enforced at register time)

- `query` / `execute` tools use `sql`; `batch` tools use `statements`; `worker` tools use `worker.path` and no SQL ([Worker actions](#worker-actions)); `verify` tools use `sql` (a `SELECT`) plus an optional `statements` (writes) and a known `verifier`.
- SQL must start with `SELECT` / `INSERT` / `UPDATE` / `DELETE`.
- No DDL (`CREATE`, `DROP`, `ALTER`, `PRAGMA`, ...) and no semicolons.
- `UPDATE` and `DELETE` **must** have a `WHERE` clause.
- `query` must use `SELECT`; `execute` and each `batch` member must not.
- Every `:param` in the SQL must be declared in `params` (or be a magic placeholder).
- `requires_auth` must be explicitly `true` or `false`.
- `requires_auth: false` is only allowed for public `query` tools with no
  `:__user_id`, no roles, and a literal `LIMIT 500` or lower.
- `cache_ttl` is only allowed on those public `query` tools, as an integer from 1 to 300.
- Every statement of a `requires_auth: true` tool — reads included — must
  reference `:__user_id` (own rows, or an `EXISTS` on a membership table), or the
  tool must declare `"auth": { "caller_unscoped": { "reason": "..." } }` with a
  non-empty reason (shared catalog data, one-time codes). Never accept the
  caller's id as a client param.
- **Open unscoped actions are denied by default (#426).** A `caller_unscoped`
  action that any signed-in user can run (it lists `"user"` in `callers`, the
  default, has no `app_roles`/`platform_roles`, and is not scheduled) must also
  be approved in the manifest's top-level `approved_unscoped` list, and must not
  return personal data:
  ```json
  "approved_unscoped": [
    { "action": "list_categories", "reviewer": "jane", "date": "2026-10-20", "reason": "Shared category list; no personal data." }
  ]
  ```
  - All four fields are required; `date` is `YYYY-MM-DD`; one entry per action.
    An entry for an action that is not open unscoped is a warning (stale).
  - An output column whose name has a part `email`, `phone`, `mobile`,
    `address`, `street`, `postcode`, `location`, `lat`, `lng`, `latitude`,
    `longitude`, `dob`, `birth`, `birthdate` or `birthday`, or a `*` / `t.*`, is
    refused even when approved. Keys and counts (`location_id`, `email_count`)
    are fine.
  - An action already registered open unscoped with the same statements is
    grandfathered: it registers with a warning (`[SECURITY]` if it returns
    personal data). Changing its SQL makes it new.
  - `pas check` runs the same policy as the `mcp-unscoped` compliance check.
    See [PAS-DATA-012](./standard/data.md#pas-data-012).
- Max 500 tools per app (the rejection names both counts: `received 537, max 500`).
  From 400 tools registration still succeeds but warns with the count, the cap
  and the headroom left (see [Budgeting for larger apps](#budgeting-for-larger-apps)).
- Tool names starting with `api_` are reserved for console-defined endpoints.
- `verify` tools must `requires_auth: true`; `:__verify_*` may appear only in
  their `statements`, only for outputs the named verifier declares, never in
  the input `sql`.

A manifest that violates any rule is rejected — the whole batch fails, so a bad
tool never half-registers.

### D1 limits

D1 refuses two things local SQLite allows (`node:sqlite`: 32,766 parameters, 500
compound terms), so an action that passes local tests can fail on every live call.
Registration checks both for each `sql` and `statements[]` entry (#571,
[PAS-DATA-023](./standard/data.md#pas-data-023)):

| Limit | D1 error | Counted |
|---|---|---|
| **100 bound parameters** per statement | `variable number must be between ?1 and ?100` | each distinct `:name` once, magic params included: the executor binds every name to one numbered `?N` and reuses it (#575), so `:from` used 3 times counts 1. Only `:__uuid` counts at every occurrence, since each is a fresh value |
| **5 terms** per compound SELECT | `too many terms in compound SELECT` | `UNION`, `UNION ALL`, `INTERSECT`, `EXCEPT`, per chain. A chain inside parentheses (subquery, CTE body, `IN (…)`, `WITH RECURSIVE` body) counts on its own. Multi-row `VALUES` is not counted |

Measured on Miniflare's D1: 100 parameters and 5 terms run, 101 and 6 fail. Live
D1 refused 10 terms and ran 4.

- An action over either limit is refused, naming the action, the statement, the
  count and the limit. Since #572 that includes one already registered with the
  same statements; none was over a limit when the exemption was removed.
- `pas check` runs the same count as the `mcp-d1-limits` check, and fails.

To stay within them, use fewer distinct parameters (or split the statement), and
nest a long union in groups of at most 5:
`SELECT * FROM (a UNION ALL b UNION ALL c) UNION ALL SELECT * FROM (d UNION ALL e)`.

Static checks cover the two known limits. To catch the next D1-only difference,
run every registered statement on Miniflare's D1 in the app's tests: apply
`migrations.json`, bind `:name` → `?` as the executor does, and run each
statement. [smsf's `tests/actions-d1.test.mjs`](https://github.com/proappstore-online/smsf/blob/main/tests/actions-d1.test.mjs)
(a private org repo) is a ~50-line example of the pattern.

### Migrations are additive

`migrations.json` is applied by the deploy before actions register, and its
lint ([PAS-DATA-002](./standard/data.md#pas-data-002)) refuses anything that is
not additive: `DROP` (`no-drop`), `DELETE`, `UPDATE` (except a backfill
`UPDATE t SET c = … WHERE c IS NULL` of a column the same migration added),
`REPLACE` / `INSERT OR REPLACE`, an upsert's `DO UPDATE`, `ALTER … RENAME` /
`DROP COLUMN`, `ADD COLUMN … NOT NULL` without a non-null `DEFAULT`, `PRAGMA`,
`ATTACH`, `DETACH`, `VACUUM`, `REINDEX`, `TEMP` objects, virtual tables other
than `fts5`, and writes to `_pas_*` tables. Change a shape by expand/contract:
add the new column or table, move the data through an action, stop reading the
old one. A constraint SQLite cannot alter in place, such as an enum-style
`CHECK` that needs a new value, is changed with a declared table rebuild
(`"rebuild": "<table>"`, [runbook](./migration-repair-runbook.md#rebuilding-a-table-701)).

## Scheduled actions

An `execute` or atomic `batch` action can run unattended on the platform's
five-minute UTC scheduler. This is the bounded SQL alternative to app-owned
Workers for reapers, expiries and summary maintenance; it is not arbitrary
per-app compute.

```json
{
  "name": "reap_stale_games_all",
  "description": "Close stale active games across active tournaments",
  "operation": "execute",
  "sql": "UPDATE games SET status = 'abandoned', updated_at = :__now WHERE id IN (SELECT id FROM games WHERE status = 'active' AND updated_at < :__now - :idle_ms LIMIT 100)",
  "params": { "idle_ms": { "type": "integer" } },
  "requires_auth": true,
  "auth": { "caller_unscoped": { "reason": "Scheduled maintenance has no human caller; rows are bounded by stale state." } },
  "schedule": { "cron": "*/15 * * * *", "params": { "idle_ms": 1800000 } }
}
```

Registration validates all of the following:

- Five numeric cron fields in UTC (`*`, lists, ranges and steps). A step is
  decimal digits only, and a bare start before a step means start..max, as in
  standard cron: `"5/15 * * * *"` fires at :05, :20, :35 and :50. Anything else
  is rejected with `schedule.cron must be a valid five-field numeric UTC cron`.
- **Every minute value is a multiple of 5** (`0`, `5`, … `55`). The platform
  ticks every five minutes and matches the minute exactly, so `"7 * * * *"`,
  `"3-59/10 * * * *"` or `"* * * * *"` would not fire as written; registration
  rejects them with
  `schedule.cron minutes must be multiples of 5 (the platform ticks every 5 minutes)`.
  Write `"10 * * * *"`, `"*/15 * * * *"` or `"0,30 * * * *"` instead. This is
  also what keeps every schedule at least five minutes apart.
- **The date can occur.** With day-of-week `*`, at least one listed
  day-of-month must exist in at least one listed month (February counts 29):
  `"0 0 31 2 *"` and `"0 0 30 2 *"` are rejected with
  `schedule.cron never fires: no listed day-of-month occurs in any listed month`.
  When day-of-week is restricted too, cron's OR rule fires it on that weekday,
  so the combination is accepted.
- Only `execute` and `batch`; `requires_auth: true`; a non-empty
  `auth.caller_unscoped.reason`. The executor binds `:__user_id` to the
  synthetic `system:schedule`, which matches no app user. Never use a human
  role guard for a scheduled action.
- `schedule.params` is an object of declared parameters only and passes the
  exact type/default validation used at runtime. There is no caller input.
- At most five scheduled actions per app.

**A scheduled action is not callable over HTTP or MCP.** `POST
/v1/apps/:appId/actions/<name>` answers `403 scheduled actions run only on the
platform scheduler` to every caller (session users, app tokens, the owner and
platform admins alike), and MCP sessions neither list nor register it. Its
`caller_unscoped` reason is only true for the schedule's fixed params. For
manual runs, register a separate user-invoked action with a role guard.

Each due minute is first written and atomically claimed in the platform D1
before the prepared action reaches the app data worker. Duplicate/overlapping
ticks cannot run it twice; a stale claim is recovered as a failure. Missed
minutes are never backfilled, and a still-claimed prior run suppresses the
next due run rather than stacking work. Five consecutive failures disable that
action until its manifest is re-registered and create an app alert.

Owners can inspect `GET /v1/apps/:appId/scheduled-runs` (optional `status`,
`limit`) or the MCP `list_scheduled_runs` tool. Registration/deploy logs print
the action name and UTC cron. Run history is kept for 30 days
(#27): the daily prune deletes runs that were due more than 30 days ago, except
a run still `claimed`.

## Verify actions

Actions are SQL, and SQL cannot replay a chess game. A `verify` action is the
trusted path for the logic SQL cannot express: the platform runs a **vetted,
platform-owned verifier module** — not app code — between a scoped read and an
optional write, so a stored fact can be derived on the server instead of
trusted from a client's claim.

```json
{
  "name": "claim_game_over",
  "description": "Record the result of my game only if replaying its moves proves it is over",
  "operation": "verify",
  "verifier": "chess.replay",
  "sql": "SELECT moves FROM games WHERE id = :game_id AND (white_id = :__user_id OR black_id = :__user_id)",
  "statements": [
    "UPDATE games SET status = 'finished', result = :__verify_result, end_reason = :__verify_reason, finished_at = :__now WHERE id = :game_id AND (white_id = :__user_id OR black_id = :__user_id) AND :__verify_over = 1"
  ],
  "params": { "game_id": { "type": "string" } },
  "requires_auth": true
}
```

How a call runs:

1. `sql` runs on the app's data worker with the usual bindings (`:params`,
   `:__user_id`) — it is the caller-scoped read that selects the input rows.
2. The rows go to the verifier named by `verifier`, which runs inside the
   platform API worker. Verifiers are pure and deterministic (no I/O, no clock,
   no randomness), bounded (at most 5 000 input rows, plus the module's own
   cap), and produce a flat record of scalar outputs.
3. If the verifier **completed** (`ok: true`), `statements` run as ONE D1
   transaction with every output bound as `:__verify_<output>`; the SQL guards
   on the verdict (`AND :__verify_over = 1`). If it could not run (`ok: false`:
   no row, missing column, malformed data), nothing is written.

The response is `{ ok, verifier, output, error?, writes? }` — `output` holds
every declared output (`null` where not applicable), `writes` the per-statement
`meta` when statements ran. A verify tool with no `statements` is a read-only
check (a read personal app token may call it; one with statements needs a
`write` token). The MCP server treats every verify tool as mutating.

### Verifiers

| Id | Input rows (from `sql`) | Outputs |
|----|-------------------------|---------|
| `chess.replay` | one row with a `moves` column (JSON array or whitespace-separated SAN/UCI), or one row per move in a `move` / `san` / `uci` column in `ORDER BY` order; optional `fen` on the first row sets the start position; ≤ 1 000 plies | `legal` (bool), `illegal_index` (int|null), `illegal_move` (string|null), `ply` (int), `over` (bool), `result` (`1-0` / `0-1` / `1/2-1/2` / null), `reason` (`checkmate` / `stalemate` / `insufficient_material` / `threefold_repetition` / `fifty_moves` / null), `turn` (`w`/`b`), `in_check` (bool), `fen` (string) |

Verifiers live in `packages/backend/src/lib/verifiers/` and are added by the
platform, never by an app; an id the platform does not know is rejected at
registration. Propose a new one in a platform issue with the input contract,
the outputs and why SQL cannot do it.

## Worker actions

A `worker` action has no SQL. The platform validates the call as for any action, then POSTs `{ action, params }` to a
route of the app's own [app worker](./app-workers.md#worker-backed-actions-operation-worker), as the caller, and
returns the worker's JSON answer. Use it for what the data layer cannot do: an external API call with a secret, a
decrypted value, an invitation.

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

In MCP the tool is listed like any other. It is a mutation by default: under `MCP_READ_ONLY` it is refused before the
executor, and its annotations say `readOnlyHint: false, destructiveHint: true`. With `"read_only": true` it runs in
read-only mode and is annotated read-only.

## Full-text search (FTS5)

A deploy migration may create an SQLite **FTS5** virtual table (#206); no other
virtual table module is accepted. Seed rows may contain any text: the
additive-only lint checks keywords in code, never inside string literals.

```json
{ "name": "0007_products_fts", "sql": "CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(product_id UNINDEXED, title, body)" }
```

**Keep the index in sync in your batch actions, not with triggers.** A trigger
that updates or deletes is refused by the deploy lint (an `AFTER UPDATE` event
included), because the automated path is additive-only. Write the row and its
index entry in the same atomic batch, scoped like any other statement. A
correlated id is `:__call_uuid` (or a client-supplied param), because `:__uuid`
is generated separately for each occurrence.

```json
[
  {
    "name": "create_product", "description": "Create a product and index it", "operation": "batch",
    "statements": [
      "INSERT INTO products (id, owner_id, title, body, created_at) VALUES (:id, :__user_id, :title, :body, :__now)",
      "INSERT INTO products_fts (product_id, title, body) SELECT id, title, body FROM products WHERE id = :id AND owner_id = :__user_id"
    ],
    "params": { "id": { "type": "string" }, "title": { "type": "string" }, "body": { "type": "string" } },
    "requires_auth": true
  },
  {
    "name": "update_product", "description": "Edit a product and re-index it", "operation": "batch",
    "statements": [
      "UPDATE products SET title = :title, body = :body, updated_at = :__now WHERE id = :id AND owner_id = :__user_id",
      "DELETE FROM products_fts WHERE product_id = :id AND EXISTS (SELECT 1 FROM products WHERE id = :id AND owner_id = :__user_id)",
      "INSERT INTO products_fts (product_id, title, body) SELECT id, title, body FROM products WHERE id = :id AND owner_id = :__user_id"
    ],
    "params": { "id": { "type": "string" }, "title": { "type": "string" }, "body": { "type": "string" } },
    "requires_auth": true
  },
  {
    "name": "search_products", "description": "Full-text product search", "operation": "query",
    "sql": "SELECT p.id, p.title FROM products_fts JOIN products p ON p.id = products_fts.product_id WHERE products_fts MATCH :q ORDER BY rank LIMIT 20",
    "params": { "q": { "type": "string" } },
    "requires_auth": false
  }
]
```

**D1 cannot export a database that contains a virtual table.** Cloudflare's
workaround is to drop the virtual tables, export, then recreate them. The
platform does not export app databases, but an owner running
`wrangler d1 export` must do this first. The FTS5 index is derived data, so it
can be rebuilt from the base table.

## Link previews and sitemap (`page_meta`, `sitemap`)

A public-record `page_meta` route may declare `"not_found": 404`. A successful
empty result from its public query then serves HTTP 404 with `noindex, nofollow`
for GET and HEAD. Omit it to preserve the default SPA fallback. Transport errors,
timeouts and malformed responses always retain the existing fallback; private
and operator screens are outside this policy. Use the same publication/privacy
filters in the metadata query and sitemap so unpublished records stay absent.

Link unfurlers (LinkedIn, Slack, WhatsApp) and non-rendering crawlers never run
your JavaScript, so a title set by the SPA is invisible to them. Declare which
paths have their own preview, and the host rewrites `<title>`, `og:title`,
`og:description` and `og:image` for them from one of your **public** query
actions (#210). Both keys sit at the top level of `mcp.json`, next to `tools`,
and are registered and replaced with them.

```json
{
  "tools": [
    {
      "name": "public_product_meta", "description": "Product link preview", "operation": "query",
      "sql": "SELECT p.title, p.summary AS description, p.photo_url AS image_url FROM products p WHERE p.id = :id AND p.status = 'live' LIMIT 1",
      "params": { "id": { "type": "string" } },
      "requires_auth": false, "cache_ttl": 300
    },
    {
      "name": "public_sitemap_urls", "description": "Sitemap URLs", "operation": "query",
      "sql": "SELECT '/p/' || id AS path, updated_at FROM products WHERE status = 'live' AND '/p/' || id > :cursor ORDER BY path LIMIT 500",
      "params": { "cursor": { "type": "string", "optional": true, "default": "" } },
      "requires_auth": false, "cache_ttl": 300
    }
  ],
  "page_meta": [{ "path": "/p/:id", "action": "public_product_meta", "param": "id" }],
  "sitemap": { "action": "public_sitemap_urls" }
}
```

**`page_meta`** is up to 20 routes; the first that matches a request path wins.

- `path` is literal segments plus exactly one `:placeholder`, named by `param`.
- `action` must be a `requires_auth: false` query in the same manifest that
  declares `param` and selects `title`, `description` and `image_url` (as
  columns or aliases). Registration answers `400` otherwise. The check is a
  light scan of the SELECT list, not a parser.
- For a matching public HTML GET or HEAD, the host calls the action with
  the path value. Any field it returns overrides the app-level listing and
  tenant metadata. `image_url` must be an absolute `http(s)` URL.
- **Default fail-open:** an error, an empty result without `not_found: 404`, or no answer within 1.5 s serves the
  page with app-level meta and a `200`. The rewritten page is cached with the
  page at the edge.

**`sitemap`** names a public query that returns `path` and `updated_at` and
declares a `cursor` param. The host serves `/sitemap.xml` from it:

- It pages with `cursor` set to the last row's `path` (`''` first): keyset
  paging, `WHERE path > :cursor ORDER BY path`. It stops at an empty page, a
  cursor that does not advance, or 20 pages.
- `path` must be same-origin (starts with `/`). `updated_at` is epoch ms or an
  ISO date and becomes `<lastmod>`.
- The sitemap is cached for an hour. If the action fails, the host answers
  `503` rather than publish an empty sitemap. With no `sitemap` declared, a
  static `sitemap.xml` in your build is served as before.

Every uncached HTML hit on a matching path costs one action call, so declare
`cache_ttl` on these actions (see
[Public actions: rate limit and cache](#public-actions-rate-limit-and-cache)).
Host calls use a service binding and are not subject to the anonymous rate
limit.

## Cross-origin isolation (`isolation`)

Off by default. `SharedArrayBuffer`, high-resolution timers and WebAssembly threads only work
on a page that is *cross-origin isolated* (`self.crossOriginIsolated === true`), which needs
`Cross-Origin-Opener-Policy: same-origin` plus a `Cross-Origin-Embedder-Policy`. An app that
needs them opts in:

```json
{ "isolation": "cross-origin" }
```

| Value | Headers the host adds | Browsers |
|---|---|---|
| *(absent)*, `null`, `"none"` | none: the default | all |
| `"cross-origin"` | `COOP: same-origin` + `COEP: credentialless` | Chromium and Firefox. **Safari does not support `credentialless`, so the page is not isolated there.** |
| `"cross-origin-strict"` | `COOP: same-origin` + `COEP: require-corp` | every browser that supports isolation, at the price below |

The headers go on **this app's pages** (COOP and COEP) **and its scripts** (COEP only: a Worker or
service worker must carry the embedder policy of the page that starts it). Images, styles, fonts
and data files are same-origin, which both policies let through, so they are left alone. Every
other app is unchanged. Registered with the tools and replaced by the next registration, so
removing the field turns isolation off again on the next deploy. Anything but the values above
fails registration with a 400 and writes nothing.

**What breaks once isolated: test before you ship it.**

- With `cross-origin-strict` (`require-corp`) the browser refuses every cross-origin subresource
  that does not send `Cross-Origin-Resource-Policy: cross-origin` or CORS headers: images from
  arbitrary hosts (avatars, CDNs), Google Fonts CSS, map tiles, most third-party scripts, and
  cross-origin iframes that do not set their own COEP.
- With `cross-origin` (`credentialless`) those no-CORS requests are sent *without credentials*
  instead of being blocked. Things that need a cookie from the other site (a signed-in embed,
  a paid font) stop working; public assets keep working.
- `COOP: same-origin` severs `window.opener` for any popup the app opens or that opens the app,
  so **popup-based OAuth and payment flows** that report back through the opener break. Use a
  redirect-based flow (the SDK's sign-in already is one) and test your payment provider.
- Cross-origin `<iframe>`s the app embeds must themselves be cross-origin isolated-compatible.

Verify it from the browser console: `crossOriginIsolated` should be `true`. If it is `false`,
check the response headers of the page and of the Worker script, and the console for a blocked
subresource (it names it). The edge cache can serve the previous page for up to 60 seconds after
a deploy, and a script the browser cached before you opted in keeps its old headers until its
file name changes (a new build does that).

## Embedding (`embed`)

Off by default. A hosted app's `Content-Security-Policy: frame-ancestors` lists only the
app itself and PAS's own surfaces (storefront, console, dashboard, admin, agents), so no
other site can put it in an `<iframe>`. A creator who wants an embeddable widget or booking
form on their own website, in Notion or on a partner page opts in, naming the sites:

```json
{
  "embed": { "allow": ["https://example.com", "https://*.partner.com"] }
}
```

The host appends exactly those origins to `frame-ancestors` for **this app only**; every other
app, and an app with no `embed`, is unchanged. Registered with the tools and replaced by the
next registration, so removing the field closes the app to other sites again on the next deploy.

| Rule | |
|---|---|
| Origins | `https://` only, written as an origin: no path, query, credentials or other scheme. Lowercased. Non-ASCII hosts as punycode. Optional `:port`. |
| Count | At most 10 distinct origins. An empty `allow` is the same as no `embed`. |
| Wildcards | One, as the first label (`https://*.partner.com`). Never a bare `*`, never on a public suffix (`*.co.uk`) or a shared-hosting domain (`*.github.io`, `*.pages.dev`, `*.vercel.app`, `*.notion.site`, …), where any stranger's page would match, and never on `proappstore.online`: that is the cross-app wildcard #436 removed. Name the origin instead. |
| Errors | A bad entry fails registration with `embed.allow[i] …`; nothing is written and the previous list stays. |

**The trade-off: clickjacking.** A site that can frame your app can lay a transparent overlay
over it so that a signed-in user clicks one of your real buttons thinking it is something
else. Only list sites you control or trust, and prefer exact origins to a wildcard. For an
embedded flow, confirm anything sensitive (a payment, a deletion, a change of email) with a
second step inside the app, such as a typed confirmation or a separate confirm page, and do
not rely on the frame alone to prove the user meant it.

Notes: `X-Frame-Options: SAMEORIGIN` stays on every response for browsers that predate CSP
`frame-ancestors`; every current browser applies `frame-ancestors` instead, which is what lets
the listed sites embed the app. The list reaches HTML pages only, and a page already in the edge
cache can carry the previous list for up to 60 seconds after a deploy. The host re-checks every
stored origin before writing it into the header.

## Operator console gate (`operator`)

An app with an operator or admin console declares the path prefix it lives under
and the app role that may load it (#229):

```json
{
  "tools": [],
  "operator": { "prefix": "/admin", "role": "operator" }
}
```

The host then serves `/admin` and everything under `/admin/` only to a signed-in
user who holds the `operator` app role. It asks the backend on every request, so
revoking the role takes effect on the next request.

- **No session:** a page navigation is redirected to sign-in
  (`/.pas/auth/start?return_to=<path>`). Any other request gets `403`.
- **Signed in without the role:** `403`.
- **Role lookup failed:** `503`. The host never serves the path when it cannot
  check the role.
- **Caching:** gated responses are `Cache-Control: private, no-store` and never
  go into the edge cache.
- **Deep links:** an extension-less path under the prefix falls back to
  `<prefix>/index.html` if the build has one, otherwise to the app's own
  `index.html`.

`prefix` is lowercase path segments (`[a-z0-9_-]`, each starting with a letter or
digit), not `/`. `role` is an app role name and cannot be `member`, because every
signed-in user holds it. One gate per app. Like `page_meta`, it is replaced with
the manifest on every registration. Removing it from `mcp.json` removes the gate.

**What the gate protects is the bundle, not the data.** Only files under the
prefix are protected. A console that is lazy-loaded routes in the main SPA ships
its code in `/assets/`, which stays public. To keep the console code private,
build it under the prefix, for example a second Vite entry with
`base: '/admin/'` output to `dist/admin/`. Either way, every operator read or
write must still be a registered action with `auth.app_roles: ["operator"]` and
row-scoped SQL ([App Actions and Data Access Security](./app-actions-security.md)).

If the app is a PWA, keep the prefix out of the service worker: add it to
`navigateFallbackDenylist` and to workbox `globIgnores`. Otherwise precaching
would request gated files for every visitor, and the refusals would fail the
service worker install.

## Private apps (`visibility`)

A personal or invite-only app declares itself private (#259):

```json
{
  "tools": [],
  "visibility": { "mode": "private", "roles": ["viewer"] }
}
```

The whole app — `/`, every asset, `/.pas/api/*`, `/.pas/data/*`, its actions, its
`mcp.proappstore.online/mcp/apps/<id>` endpoint and its storefront listing — is
then available only to the app's **team** (its creator, any team member, platform
admins) and to users holding one of `roles`, read like every other app-role gate
(#696). Grant those roles with the normal invite flow. `/.pas/auth/*` stays reachable, so a visitor can still sign in.

- **No session:** a page navigation is redirected to the platform sign-in page
  (`/.pas/auth/signin?return_to=<path>`), which offers GitHub, Google, an emailed
  sign-in link and email + password — the app's own sign-in screen is behind the
  gate. Any other request gets `403`.
- **Invite links** (`https://<app>/join/<code>`): a signed-out invitee signs in on
  that page and comes back; a signed-in invitee the app does not admit yet is sent
  to the platform invite page (`/.pas/auth/join`), which redeems the code for this
  app on a click and returns to the link — now admitted.
- **Signed in, not on the team and without a listed role:** `403`.
- **Lookup failed:** `503`. Nothing is served when the check cannot run.
- **Caching:** every response is `Cache-Control: private, no-store` and never goes
  into the edge cache.
- **SDK:** pages of a private app carry `<meta name="pas-visibility"
  content="private">`. With it (or `new ProAppStore({ visibility: 'private' })`),
  `storage.publicUrl()` returns a same-origin `/.pas/api/...` URL that works in an
  `<img>` for signed-in users the app admits (and only on the app's own origin),
  and `counters.list/get` send the session.
- **`data-<app>.proappstore.online`** is not gated by the host; the data worker
  already requires a team `developer` role for raw SQL.

`mode` is `public` (the default) or `private`. `roles` is 0–5 app role names, and
cannot include `member`, because every signed-in user holds it. With no roles, only
the team can use the app. A private app **cannot register a public action**
(`requires_auth: false`) or a public console endpoint, so `page_meta` and
`sitemap`, which need one, are not available to it either. Its public storage,
counters and rooms are limited to the same callers.

The declaration registers with the tools, so a manifest with `"tools": []` still
registers when it declares `visibility`. `pas publish` exits non-zero, and an Agent
Teams deploy is parked for a human, if a private declaration fails to register —
until it registers, the app is served publicly.

Like `operator`, it is replaced with the manifest on every registration: removing
it from `mcp.json` makes the app public again. Deleting the app's tools does not.
See [Authorization Model](./authorization-model.md#private-apps-visibility-private-who-may-use-the-app-at-all)
for where each surface is enforced and what is not covered.

## App workers and inbound hooks (`worker`, `hooks`)

Two more manifest keys configure server-side code (prototype; see
[App workers](./app-workers.md) for the full reference):

- **`worker`**: `{ "secrets": ["NAME"], "schedules": [{ "name", "cron", "params?" }] }`.
  It names the app secrets the app worker may read and up to 3 schedules on the
  5-minute platform tick.
- **`hooks`**: up to 10 entries of `{ "name", "verify": { "kind", "secret" }, "to" }`.
  - Each hook gets a public URL, `https://api.proappstore.online/v1/apps/<app>/hooks/<name>`.
  - The platform verifies every delivery before any app code runs. It
    de-duplicates on a key from the signed bytes: the body's SHA-256, or
    Stripe's event id. The unsigned delivery-id header is shown, not trusted
    (#317, [app workers](./app-workers.md)).
  - `to` is `"worker"`, or `{ "action", "params" }` to run one hook action as
    `system:hook`.

Both are replaced with the manifest on every registration, like `operator`.
Removing one from `mcp.json` removes its schedules or hooks.

## Per-user secrets (`user_secrets`)

`user_secrets` lists the names under which each signed-in user may store their
own secret for this app, such as their own API key (#587):

```json
"user_secrets": [
  { "name": "OPENAI_KEY", "label": "OpenAI admin key", "description": "Reads your organization's costs" }
]
```

- At most 10 entries. `name` is uppercase with underscores (like an app
  secret); `label` (up to 80 characters) and `description` (up to 500) are
  required, for the consent screen and the listing.
- The user stores a value with `app.userSecrets.set(name, value)`, which calls
  `PUT /v1/apps/<app>/user-secrets/<name>` with `{ "value" }`. A name not
  declared here is refused (400). `GET /v1/apps/<app>/user-secrets` returns the
  user's names with `updatedAt` and `lastUsedAt`, never values. `DELETE …/<name>`
  removes one, declared or not.
- All three routes act for the signed-in user only, and only from the app's own
  origin (`authMode: 'platform-cookie'`, as for the proxy). A direct API call
  gets 403. Writes are limited to 30 a minute per user and app. A value is at
  most 4096 characters.
- Values are sealed like app secrets (envelope AES-256-GCM under the platform
  KEK) with the JSON array `[app, user, name]` as associated data, so a row copied to another user
  or app does not decrypt. No route, log or error returns a value.
- A value reaches the outside world only through the proxy. A rule added with
  `pas proxy allow <pattern> --inject bearer --user-secret NAME`
  (`secretScope: "user"` on `PUT /v1/apps/<app>/allowlist`) injects the
  **calling session user's** own secret. A user who has none gets
  `412 { "error": "user_secret_missing" }`. The rule never falls back to an app
  secret. User-scoped rules support `query`, `header` and `bearer` injection,
  not `oauth2_cc`.
- The list is replaced with the manifest on every registration. Removing a name
  stops new writes to it but keeps the values users already stored. A user's
  values are deleted with their account in the app
  (`DELETE /v1/apps/<app>/users/<id>/account`), and every user's are deleted
  with the app.

- A user-scoped rule whose name is no longer declared is refused (403). A
  value may not contain control characters (CR, LF, NUL and the rest).
- Proxy calls through a user-scoped rule count against the app's daily proxy
  budget and the caller's share of it, like any other proxy call.

**What user secrets protect, and what they do not.** A user's secret is
protected from other users and from other apps: nobody else can read, use or
overwrite it, and it is never returned. It is **not** protected from the app's
developer. The developer writes the app's JavaScript and controls its proxy
allowlist, so they decide which hosts a user's key is sent to, and can add a
rule that sends it to a host they control. A user who stores a key is trusting
the app's owner with that key. Transferring the app to a new owner hands that
power to the new owner, and the stored values stay. Users should give an app a
key scoped to what it needs (a read-only or admin-costs key, not a full key).

App workers cannot read user secrets yet.

## Rooms (`rooms`): who may join, and app-worker events

Rooms are WebSocket fan-out for an app's signed-in users (`app.rooms.join(id)`).
Since #351 the platform also enforces **who may be in a room**, and an app worker
can **publish** events into its own app's rooms (ADR-010).

**Who may join**, decided from the room id:

- `user:<uid>` is reserved: only the signed-in user `<uid>` may join it. Use it
  for one user's events (notifications, inbox).
- A room whose id starts with a prefix you declare admits only the users your
  authorize action returns a row for:

  ```json
  {
    "rooms": [{ "pattern": "chat:*", "authorize": "can_join_campaign" }],
    "tools": [{
      "name": "can_join_campaign", "operation": "query", "requires_auth": true,
      "sql": "SELECT 1 AS ok FROM campaign_members WHERE campaign_id = :key AND user_id = :__user_id LIMIT 1",
      "params": { "key": { "type": "string" } }
    }]
  }
  ```

  The action runs as the joining user, with `room` (the full id) and `key` (the
  part after the prefix) as params. It must be a `query` that requires sign-in,
  lists `"user"` in its `callers`, takes no other required param, and is neither
  scheduled nor `step_up`. Its own `auth.app_roles` apply. At most 20 patterns;
  the longest matching prefix wins; `user:*` cannot be declared.
- Every other room is open to every caller the app's visibility admits, as before.

A refused join closes `4401 room_forbidden`, and the SDK does not retry it. The
room re-runs the rule on its open sockets every 60 s, so a membership you revoke
closes within a minute. Deleting an action a room pattern names is refused (409)
until the pattern is removed.

**Video** (`app.video`, #712) rides the same rule. A room's `authorize` action also
admits a user to its video. Add `"publish": "<action>"` beside `authorize` to say who may
*publish*; it is held to the same rules as `authorize` (a `query` action that requires
sign-in, lists `"user"` in its callers and takes only `room` and `key`). Without it
nobody publishes and everyone the room admits only watches:

```json
"rooms": [{ "pattern": "show:*", "authorize": "can_join_show", "publish": "can_go_live" }]
```

A publish check is re-run on every publish call, so revoking it stops the next track.
At most 4 publishers per room (a fifth gets 409). Video runs on the Cloudflare Realtime
SFU; the app never holds its credentials.

**Publishing** is for the app worker only: `pas.rooms.publish(roomId, data)`
(see [App workers](./app-workers.md#rooms-notify-connected-clients)). Browsers
receive it with `room.onEvent()`; a peer can never send one.

## Console operator view (`operator_view`)

> This section is the contract reference. For the overview, the agent workflow, a worked
> example, the API and error-code reference and custom admin panels, see
> [Admin console](./admin-console.md). Existing #240 apps adding admins should read the
> [migration guide](./admin-console-migration.md).

The app's owner oversees it from the Creator Console: **Operator** tab,
`console.proappstore.online/#/apps/<app-id>/operator` (#240). Every owned app
gets a baseline there: users holding app roles and 30-day activity, plus the
app's **platform-held users** (#246). `GET /v1/apps/<app-id>/operator/users`
returns every user with an app role or recorded activity: platform user id,
login, avatar, roles, join date, last activity and `activity`
(`active` within 30 days, `inactive`, `never_seen`). It never includes email.
Each person appears once (#347): an older grant keyed by a GitHub login belongs
to the `gh:` user with that login, as role checks match it, so its roles are
merged there and it isn't counted twice. A grant keyed by a login nobody has
signed in with yet stays its own entry.
It returns 50 per page, `q` matches a login prefix or an exact id, and each read
is audited as `read:platform-users`. The platform has no user suspension of its
own; an app's suspensions are its contract's `suspensions` resource. An app
adds its own operator data and actions by declaring an `operator_view`
contract in `mcp.json`. The console renders it with generic code; there is no
per-app console code.

```json
{
  "tools": [
    {
      "name": "op_list_reports", "description": "Open problem reports", "operation": "query", "requires_auth": true,
      "sql": "SELECT r.id AS report_id, r.reported_user_id, r.reason, r.created_at FROM reports r WHERE r.status = 'open' ORDER BY r.created_at DESC LIMIT 200",
      "params": {},
      "auth": { "app_roles": ["operator"], "caller_unscoped": { "reason": "Operators triage every report." } }
    },
    {
      "name": "op_suspend_user", "description": "Suspend a user", "operation": "execute", "requires_auth": true,
      "sql": "UPDATE members SET suspended = 1 WHERE id = :user_id",
      "params": { "user_id": { "type": "string" } },
      "auth": { "app_roles": ["operator"], "caller_unscoped": { "reason": "Operators suspend any member." } }
    }
  ],
  "operator_view": {
    "version": 1,
    "resources": [
      {
        "id": "open_reports", "kind": "reports", "title": "Open reports", "action": "op_list_reports",
        "columns": [
          { "key": "reason", "label": "Reason" },
          { "key": "reported_user_id", "label": "Reported user" },
          { "key": "created_at", "label": "Filed", "format": "datetime" }
        ]
      }
    ],
    "actions": [
      {
        "id": "suspend", "title": "Suspend user", "resource": "open_reports", "action": "op_suspend_user",
        "params": { "user_id": "reported_user_id" }, "confirm": "Suspend the reported user?"
      }
    ]
  }
}
```

- **`version`** is required. `1` is the only version today. A later version adds
  fields or kinds and keeps accepting `1`.
- **A resource** is a panel. `kind` is `users`, `reports`, `suspensions`,
  `verification` or `metrics`, and the console groups panels by kind. `action`
  names one of the app's registered **query** actions, called with no params.
  `columns` (1 to 12) are the fields shown, each one selected by that query. The
  column `format` is `text` (the default), `number`, `datetime`, `boolean` or
  `badge`. A `metrics` resource shows KPI tiles; every other kind shows a
  table. A `metrics` resource without `series` is an aggregate (#245). Every
  column must be `number`, and its read returns at most one row, with each value
  a finite number or `null`. Extra rows and non-numeric values (an email, a
  name) never leave the platform: `caller_unscoped` is for aggregates that
  return no row data (PAS-AUTH-016).
- **An action** is a row button on one resource. `action` names a registered
  **write** action (`execute` or `batch`; a `verify` action is refused). `params` maps each of its
  params to a column of the row, and every required param must be mapped.
  `confirm` is the question the owner confirms before it runs.
- **Every referenced action** must require sign-in and declare `auth.app_roles`
  without `member`. Public, `member`-gated and scheduled actions are refused, so
  operator data is never readable by every signed-in user.
- **Strict validation.** Unknown fields, kinds, formats and versions are
  refused at registration, with the registration failing as a whole. Like
  `page_meta`, the contract is replaced with the manifest, and removing it
  returns the app to the baseline.

### Lists: search, paging, detail, status and related

A `users`, `reports`, `suspensions` or `verification` resource may also declare
search, keyset paging, a per-record detail page, a status workflow and a
related list. Each is optional, and each is backed by the app's own role-gated query
actions:

```json
{
  "id": "members", "kind": "users", "title": "Members", "action": "op_list_users",
  "columns": [{ "key": "display_name", "label": "Name" }, { "key": "user_id", "label": "User ID" }],
  "search": { "param": "q" },
  "page": { "param": "after", "column": "user_id" },
  "detail": {
    "action": "op_member_detail", "param": "user_id", "key": "user_id",
    "fields": [{ "key": "display_name", "label": "Name" }, { "key": "email", "label": "Email" }]
  }
}
```

- **`search.param`** is an optional string param of the list action. It receives
  the owner's search text (up to 100 characters). The app's SQL decides what it
  matches, for example `WHERE (:q IS NULL OR display_name LIKE '%' || :q || '%')`.
- **`page`** is keyset paging. `param` is an optional string param that receives
  the last row's `column`, which must be a declared column, for example
  `AND (:after IS NULL OR id > :after) ORDER BY id`. The list query must `ORDER BY`
  and end with a literal `LIMIT` of 1 to 200, which is the page size. A full page
  returns a `next_cursor`; a short page ends paging.
- **`detail`** runs `action` with `param` set to the row's `key` column. `key`
  must be a declared column. `fields` (1 to 24) are what the detail page shows,
  each one selected by that query. The detail action may take no other required
  params. Declare `step_up` on it when opening a record should need a recent
  sign-in.
- **`status`** declares a workflow: `column` (a declared column holding the
  row's state), `states` (1 to 12 `{ value, label }`), and optionally `param`,
  a string param of the list action that filters by state (`?status=`, which
  must be a declared state).
- **`related: { resource, param }`** lists this resource per record of another
  resource that has a detail page. The console shows it on that record's page,
  passing the record's key to `param`. For example, a `suspensions` resource
  related to `members` is each member's suspension history.
- These are refused on `metrics` resources.

**Row actions** (`actions[]`) may also declare:

```json
{
  "id": "resolve", "title": "Resolve", "resource": "open_reports", "action": "op_resolve_report",
  "params": { "report_id": "report_id", "from_status": "status" }, "confirm": "Mark this report resolved?",
  "transition": { "from": ["open", "reviewing"], "to": "resolved" }, "target": "report_id"
}
```

- **`transition`** makes the action a status change. It is offered only on rows
  whose status is in `from`, and `to` must be a declared state. The app's SQL
  must enforce it: one param must be mapped to the status column and used by
  the write, for example `UPDATE reports SET status = 'resolved' WHERE id =
  :report_id AND status = :from_status`. In a `batch`, **every** statement must
  use that param (#340): the batch commits each statement it runs, so one that
  ignores the status would still write on a stale status. Guard a statement on
  another table with `EXISTS (SELECT 1 FROM … WHERE id = :id AND status =
  :from_status)`, ahead of the statement that changes the status. Registration
  refuses an unguarded statement, and the console refuses to run one stored
  before this rule. The platform refuses a row whose status is not in `from`
  with a 409. A write that changes nothing (someone else moved the record
  first) is also a 409, and is audited with status 409.
- **`destructive: true`** marks an irreversible or account-affecting action,
  such as a suspension. Its registered action must declare `step_up`, so it
  needs a recent sign-in. The console styles it as dangerous and offers a
  re-sign-in when it is refused.
- **`target`** is the resource column whose value the audit records as the
  record acted on. It defaults to the first mapped column.
- An action's registered action must be an `execute` or `batch` write.

### Identity verification

A `verification` resource is an ID-check queue. Its rules are stricter than
other lists, because identity data and decisions are sensitive:

- It must declare `status` (for example pending, approved, rejected) and
  `detail`.
- Its detail action must declare `step_up`, so opening a check needs a recent
  sign-in.
- The detail fields must include the status column and every column its
  decisions map, so decisions can be taken on the record page.
- Every row action on it must be a guarded `transition` whose action declares
  `step_up`. There are no unguarded or unauthenticated decisions.
- `detail.evidence` (1 to 6 `{ field, label }`) names detail fields that hold
  a document path in the app's review storage, `_review/u/<uid>/<path>` (the
  #208 namespace: `pas.storage` uploads under `_review/`).

```json
"detail": {
  "action": "op_kyc_detail", "param": "request_id", "key": "request_id",
  "fields": [{ "key": "full_name", "label": "Name" }, { "key": "status", "label": "Status" },
             { "key": "request_id", "label": "Request" }, { "key": "document_path", "label": "ID document" }],
  "evidence": [{ "field": "document_path", "label": "ID document" }]
}
```

**How evidence is served.** The record route never returns a document path;
each evidence field comes back as `true` or `false` (is a document there). The
console fetches a document from
`GET /v1/apps/:appId/operator/resources/:id/records/:key/evidence/:field`,
which:

- requires a recent **passkey** step-up (#244). A fresh OAuth or password
  sign-in does not count, and nothing is read first. Any other session gets 403
  `step_up_required` with `method: "passkey"`. The console then runs the passkey
  ceremony on the platform relying party (`proappstore.online`, so it works at
  `console.proappstore.online`, at `proappstore.online/app/` and with a passkey
  enrolled in any app, #699), offering to
  register a passkey first if there is none, and retries with the short-lived
  step-up session it gets back, held only in memory;
- runs the detail action again (role gate, `step_up`, audit) and takes the
  path from that fresh row, never from the client;
- serves only a `_review/u/<uid>/<path>` object in this app's own storage, so
  no other namespace, app or storage path is reachable;
- requires the caller to hold one of the app's review roles (mcp.json
  `storage.review_roles` or `PUT /v1/apps/:appId/storage-config`), so the
  operator view never widens who may open review documents. The owner holds a
  review role the app declares in `roles` (#696);
- serves PDF and image types only, `private, no-store`, `nosniff`, with
  `default-src 'none'`;
- records the read in `storage_review_access` (the #208 trail) and in
  `app_action_audit` as `evidence:<resource>.<field>`.

### Metric time series

A `metrics` resource shows one row of KPI tiles by default. With `series` it
becomes an app-wide time series, with a summary value per measure and a chart
and data table per breakdown value:

```json
{
  "id": "growth", "kind": "metrics", "title": "Sign-ups", "action": "op_daily_signups",
  "columns": [{ "key": "day", "label": "Day" }, { "key": "plan", "label": "Plan" }, { "key": "signups", "label": "Sign-ups" }],
  "series": {
    "time": { "column": "day", "grain": "day" },
    "range": { "from_param": "from", "to_param": "to", "default_days": 30, "max_days": 366 },
    "measures": [{ "column": "signups", "label": "Sign-ups", "unit": "count", "aggregation": "sum" }],
    "dimension": { "column": "plan", "label": "Plan", "max_values": 5 }
  }
}
```

- **`time`**: the column holding each row's date (`YYYY-MM-DD`, an ISO
  date-time, or epoch seconds or milliseconds), and the grain the query
  returns: `day`, `week` (weeks start on Monday) or `month`.
- **`range`**: two optional string params of the query that receive the
  requested dates, for example `WHERE day >= :from AND day <= :to`.
  `max_days` (1 to 731) caps any request, and `default_days` is the window
  shown first. The query must end with a literal `LIMIT` of at most 5000.
- **`measures`** (1 to 4): each is a declared column with an explicit `label`,
  a `unit` (`count`, `percent`, `seconds`, `bytes`, or `currency` with an ISO
  `currency` code), and an `aggregation` (`sum`, `avg`, `min` or `max`). The
  aggregation applies when rows are rolled into a bucket and to the summary
  over the whole range.
- **`dimension`** (optional, one measure only): a breakdown column. The
  `max_values` (1 to 8) largest values are shown, and the response says how
  many were left out.

The console reads it from
`GET /v1/apps/:appId/operator/metrics/:id?from=&to=&grain=`. Before the query
runs, the platform refuses malformed dates, `from` after `to`, a future `to`,
a range longer than `max_days`, and a grain finer than the declared one. It
passes the range to the two params, rolls the rows up into every bucket of
the range (a bucket with no rows is `null`, not `0`), and returns only the
declared measures. The query runs under its own `auth.app_roles` and
`step_up`. The audit row records `series:<id>` and the range
(`2026-09-01..2026-09-30/day`), never a value. A series resource cannot be
read through the plain resource route.

### Operator audit trail

The console's **Audit trail** panel lists what the app's owner, and any admitted
admin (`admin_access`, below), did in the operator view, each under their own id:

- entering the view, once per visit (a console tab session per app);
- list, record, document and metric reads;
- row actions, and every refused attempt with its status.

Each row shows who, when, what, which record (`target`), the role that
allowed it, and the outcome. It never shows tokens, action params, document
paths or query results.

`GET /v1/apps/:appId/operator/audit` returns 50 rows a page, newest first,
with `?cursor=` and these filters:

- `?kind=` is one of `enter`, `audit`, `read`, `detail`, `evidence`,
  `series`, `action`.
- `?outcome=` is `success` or `refused`.
- `?actor=` and `?target=` match exactly. `?target=` needs a recent sign-in, like the
  targets it would reveal (#345): without one it is refused with `step_up_required`.
- `?from=` and `?to=` are dates spanning at most 366 days.

Targets of identity-verification reads and document views are hidden (with
`target_hidden: true`) until the owner has signed in recently. Reading the
trail is itself recorded.

A document view is recorded with its final status (#345): 200 when the document
is served, 404 when the record has none or it is missing, and 415 when its type
can't be viewed. Refusals are recorded under the kind of the route that refused
them, read after `apps/<id>/operator`, so an app named `operator` is no special
case. An action, resource or evidence field the contract doesn't declare is
recorded as `(undeclared)`, never as the caller wrote it (#343).

The trail is owner-only; `admin_access` does not open it. An app can require more by declaring
`"audit": { "app_roles": ["operator"] }` at the top level of `operator_view`:
the owner must then also hold one of those roles (never `member`). When the app
declares that role in `roles` (above), the owner holds it already, and the
trail row shows `role_via_owner: true` for every read the role came from ownership.

### Authoring tools (MCP)

Six MCP tools on `mcp.proappstore.online/mcp` help write an `operator_view` and
apply it (#295, #296). All but `list_admin_capabilities` are owner-only (it
needs only a signed-in caller), and only `apply_admin_update` writes. None of them reads app data, so their output never holds a field value.

- `list_admin_capabilities` returns the resource kinds, column formats, action
  operations, limits (20 resources, 20 actions, …), features, the
  sensitive-field list, the rules that depend on the app's tools, and a JSON
  Schema of `operator_view` including `admin_access`. The backend builds the
  schema from the validator's own constants
  (`GET /v1/operator-view/capabilities`).
- `inspect_admin_console(appId)` returns the stored contract, the actions it
  references and the gaps against the app's current tools. A gap is
  `action_missing`, `wrong_operation`, `not_role_gated`, `public_action`,
  `scheduled_action`, `not_user_callable`, `step_up_missing`,
  `column_not_selected` or `sensitive_field`. The response also says what
  renders per resource (`GET /v1/apps/:appId/operator-view/inspect`).
- `preview_admin_console(appId, proposal, tools?)` runs the platform's own
  validator on a proposal, against the registered tools or a proposed `tools`
  array. When valid, it renders the tabs, columns, actions, the role access
  matrix and the blocked fields. It stores nothing
  (`POST /v1/apps/:appId/operator-view/preview`).
- `propose_admin_update(appId, proposal, validateAgainstActions = true, tools?)`
  validates without applying. `valid` is the platform validator's own verdict:
  a proposal it refuses is one a deploy would refuse. It returns the
  normalized contract and `errors`, `warnings`, `missing_requirements` and
  `security_issues`, each with a path. Structural errors all come back
  together. With `validateAgainstActions: false` it checks the structure
  only (`POST /v1/apps/:appId/operator-view/propose`).
- `validate_admin_security(appId, proposal, tools?)` runs the security and
  compatibility checks and returns `passesSecurityGates`. Each issue has a
  path, a code and a severity (`POST /v1/apps/:appId/operator-view/security`).
  - **Errors:** a declared column on the sensitive-field list, an action that
    is not registered, a destructive action without `step_up`, `member` or
    `public` as an audit or admin role, or a write whose `UPDATE`/`DELETE` uses
    no param mapped from the row.
  - **Warnings:** a role nobody holds and no action uses, audit roles the owner
    holds none of, an admin role no referenced action allows, a `DELETE` that
    is not declared destructive, `SELECT *`, a read scoped to the caller
    (`:__user_id`), and a list read with no literal `LIMIT`.
- `apply_admin_update(appId, proposal, { confirm: true, message?, dry_run?,
  wait_seconds? })` validates the proposal against the tools in the app
  repo's own `mcp.json`. It refuses anything invalid or failing a security
  gate. Otherwise it commits one change, `operator_view` in `mcp.json`
  replaced in place, on `main`. It never writes anything else, and never
  under `.github/`. It then waits up to `wait_seconds` (default 120) for the
  deploy that registers it, and reports `registered`, `pending`, `failed` or
  `deployed_contract_differs`. Without `confirm: true` it refuses; with
  `dry_run: true` it shows the change and writes nothing.

### Admin access (`admin_access`)

An app can declare which app roles may use its admin console (#291):

```json
"operator_view": { "version": 1, "admin_access": { "roles": ["admin", "moderator"] }, "resources": [], "actions": [] }
```

`roles` is 1–5 app role names, never `member` (every signed-in user holds it)
or `public`. Who may read the audit trail stays `audit.app_roles` above, so
`audit_required_role` is refused. Without `admin_access` the console is owner-only.

**Who it admits (#293).** A holder of one of these roles is admitted to the
operator view beside the owner: the context, resource rows, records, evidence,
metric series, row actions and the visit record. The audit trail and the
platform users list stay owner-only. The role is read from `app_roles` on every
request, so revoking it, or dropping `admin_access`, refuses the next request.
It is matched on the holder's user id (and, for a GitHub session, its login),
never on a credential or Google account's display name (#272). In the Creator
Console the **Operator** tab shows only when the platform admits the caller: the
console reads `GET /v1/apps/:appId/operator` and never infers access. An app
the caller administers without owning or joining the team is listed by
`GET /v1/me/administered-apps` and offers only that tab (#297); `/v1/apps`
stays the owner and team list. Anyone else —
an undeclared role, `member`, a lesser team role, another app's owner, a
signed-out caller — gets a `403` (`401` when signed out) before anything is read.

Admission grants no action by itself: every read and write still runs the
referenced action under its own `auth.app_roles` and `step_up`, as below, and
is audited under the admin's own id. The owner is the exception only for the
roles the app declares in [`roles`](#declared-roles-roles): they hold those
without a grant. Refused attempts by an admitted admin join
the audit trail exactly as the owner's do. So list each admin role in the
`auth.app_roles` of every action its holders should use. Otherwise
`validate_admin_security` warns `admin_role_grants_nothing`.

**Custom admin panels (#299).** For workflows the contract can't express, an
app builds its own panel on its own origin with the SDK's `AdminConsole`,
`useAdminContext`, `useAction` and `ActionError`. The panel calls the same
registered actions, so the same role gates apply. See
[Admin console → Custom admin panels](./admin-console.md#custom-admin-panels).

**Only declared columns and fields leave the platform.** A query may select
more (an internal id, a hash): the operator read routes return only the
declared keys, in declared order, and a declared key the row lacks comes back
as `null`.

**Sensitive fields are never returned, even when declared (#294).** On top of
the declared-only rule, the platform blocks field names on its
PAS-SENSITIVE-FIELDS list (`packages/backend/src/lib/sensitive-fields.ts`), for
every caller, owners and admins included. It applies to resource rows, KPI
panels, related lists and record detail, after the data worker answers and
before anything leaves. A blocked field is simply absent, never an error, and
only its name is logged. A metric series applies it to its columns too (#336):
a blocked measure is dropped, and a blocked dimension loses its breakdown. A
series whose time column is blocked, or a paged resource whose cursor column is
blocked, is refused with a 409 before its query runs, because the cursor is
returned as is.

A name is sensitive when one of its words (split on `_`, `-`, camelCase and
between letters and digits, so `token2` is `token`) is one of:

`password` `passwd` `passphrase` `pwd` `secret` `secrets` `token` `tokens`
`jwt` `bearer` `cookie` `cookies` `key` `keys` `apikey` `hash` `hashed` `salt`
`credential` `credentials` `ciphertext` `dek`

It is also sensitive when one of its words ends in `secret`, `secrets`, `token`
or `tokens` (`clientsecret`, `webhooksecret`, `sessiontoken`, `csrftoken`), when
it contains `password`, `passwd`, `passphrase`, `apikey`, `authtoken`,
`accesstoken`, `refreshtoken`, `privatekey`, `credential`, `secretkey`,
`signingkey`, `privkey`, `hmackey`, `encryptionkey`, `masterkey` or
`sessionkey` written as one word, or when it starts with `_internal`, the
convention for platform-internal fields (#335). Whole words keep `monkey`,
`hashtag`, `secretary` and `tokenizer` out. `key` has no suffix rule, because
`monkey` and `turkey` end in it: a one-word `…key` secret is caught only if it is
listed above.

Registration refuses a declared column or detail field on the list, with an
error naming the field and the term it matched, so you find out at deploy time.
If the column is not a secret, select it under a name that does not look like
one (`SELECT password_resets AS resets`). The audit trail never records field
values, so it cannot hold a blocked field.

**The contract grants nothing.** The console uses three routes (owner, or an admitted admin):

- `GET /v1/apps/:appId/operator/resources/:id` reads rows, with `?q=`,
  `?cursor=`, `?status=` and `?related=`.
- `GET /v1/apps/:appId/operator/resources/:id/records/:key` reads one record.
- `POST /v1/apps/:appId/operator/actions/:id` with `{ row }` runs a row action.
  Only the declared columns its params map are read from the row, and each must
  be a scalar.

Each runs the app's registered action with the same checks as
`POST /v1/apps/:appId/actions/:name`: the caller's own session, the action's
`auth.app_roles`, `step_up`, and the success audit of role-gated actions (#232).
For these calls the audit row also records `operator_action` (the contract
action id, or `read:<resource>` / `detail:<resource>`) and `target` (the
record's key). It still records no other params and no results. The owner or
admin must hold the role themselves (grant it in the console under **Settings →
Access**). Only the app's owner and its admitted admins can read the contract, through
`GET /v1/apps/:appId/operator`. It is not part of the public tool listing or MCP
discovery. The actions it names stay ordinary MCP tools.

## Per-app scoped tokens and grants (#457)

An OAuth sign-in that starts from `/mcp/apps/<app_id>` is bound to that endpoint (the OAuth
`resource`). Its access and refresh tokens are good for that app and nothing else:

| Token bound to | `/mcp/apps/<same app>` | `/mcp` | `/mcp/apps/<other app>` |
|---|---|---|---|
| `hiring` (app-scoped) | works | 401 `invalid_token` | 401 `invalid_token` |
| none (sign-in from `/mcp`) | 401 `invalid_token` | works | 401 `invalid_token` |

The refusal happens at the transport, before any tool runs, so an app-scoped token cannot reach
`list_app_tools` or `call_app_tool` (they only exist inside a transport), nor another app's tools.
A refresh keeps the binding, with the 90-day sliding window unchanged. Tokens issued before
resource binding existed are refused on app endpoints. Raw PAS session JWTs are rejected by the MCP transport.

Each authorization is its own **grant**. Several accounts, or several clients of one account, can
authorize the same app endpoint at once; each gets separate tokens and runs as its own user, and one
sign-in never replaces or revokes another. A grant record holds the client name, scope and
timestamps, never a token or session. `last_used_at` is the last time a token was issued from the
grant (sign-in or refresh).

API for the Creator Console (console#4). Both routes act as the signed-in account and return only that
account's grants:

- `GET /v1/apps/:appId/mcp` returns
  `{ app_id, endpoint_url, grants: [{ id, client_name, scope: "app", created_at, last_used_at }] }`
  (epoch seconds). `endpoint_url` is the app's own MCP URL.
- `DELETE /v1/apps/:appId/mcp/grants/:grantId` revokes one grant: its refresh chain and its live
  access tokens stop working at once. `404` if the grant is not this account's on this app.

Both read the MCP worker over the authenticated service binding (`/internal/users/:uid/...`,
`X-Internal-Token`); those internal routes are not public.

## Instructions and prompts (`instructions`, `prompts`)

An assistant that connects to `https://mcp.proappstore.online/mcp/apps/<app-id>` otherwise learns only
tool names and descriptions, not how the app is meant to be operated: call order, invariants, what must
never be done. Put that in the app's own `mcp.json`, one canonical text for every AI client (no
per-vendor variants; git is the version history):

```json
{
  "instructions": "# How to operate this app\nCall `get_profile` first. Never delete a title.",
  "prompts": [
    {
      "name": "tailor_cv",
      "description": "Tailor the CV to a job description",
      "arguments": [{ "name": "role", "description": "The job title", "required": true }],
      "body": "Tailor the CV for the role {{role}}. Use get_profile, then propose edits."
    }
  ],
  "tools": []
}
```

| Field | Rule |
|-------|------|
| `instructions` | Markdown string, non-empty, at most **16 KB** (UTF-8 bytes). |
| `prompts` | At most **20**. Each is `{ name, description, arguments?, body }` and nothing else. |
| `prompts[].name` | `^[a-z][a-z0-9_-]{0,63}$`, unique within the app. |
| `prompts[].description` | Required, at most 500 characters. |
| `prompts[].body` | Markdown string, non-empty, at most **16 KB**. |
| `prompts[].arguments` | Optional, at most 10: `{ name, description?, required? }`, `name` matching `^[a-z][a-z0-9_]{0,39}$`, unique within the prompt. |

Both are optional and independent. Registration (the deploy workflow, `pas publish`, the Agent Teams deploy
stage) validates them with the tools and **fails the deploy** on a violation (HTTP 400, nothing is written);
a manifest that drops them clears them. A `{{name}}` placeholder in a `body` must name a declared argument;
`prompts/get` fills it with the value the client sends and interpolates nothing else. The text is the app's
own and is never merged with user data.

On `/mcp/apps/<app-id>` the session then serves:

- `instructions` as the MCP `initialize` `instructions`;
- each prompt through `prompts/list` and `prompts/get`;
- a fixed read-only tool, **`get_app_instructions`**, for clients that only use tools. With no arguments it returns the same
  instructions text followed by the prompt list (name, description, arguments). With `prompt` (a name from
  that list) and, for a prompt that declares arguments, `arguments` (`{ name: value }`), it returns that
  prompt's rendered body, produced by the same code as `prompts/get` (same single-pass `{{argument}}` fill),
  so a tool-only client (a ChatGPT-style connector) can reach every prompt: call it first, then fetch a prompt
  by name. An unknown prompt or a missing required argument is an error result. The name is reserved on an
  app that ships a guide: an app tool of that name is skipped (and logged), as for `whoami`.

On the shared `/mcp` endpoint the same guide is reached with **`get_app_instructions(app_id, prompt?, arguments?)`**
(read-only; one tool for every app, so the shared tool count is unchanged by how many apps exist). It uses the same
`GET /v1/apps/:appId/agent-guide` fetch and the same prompt rendering as the app-scoped tool, so the text is identical;
a private app's guide is read as the caller, so it is shown to exactly the callers `list_app_tools` lists the app to.
When the app has a guide, `list_app_tools(app_id)` output starts with a line telling the caller to call
`get_app_instructions({ app_id })` first, and the `call_app_tool` description says the same. An app without a guide gets
no pointer, and `get_app_instructions` answers that it ships none.

An app with neither field behaves exactly as before: no `instructions`, no prompts, no extra tool. The
platform reads the guide from `GET /v1/apps/:appId/agent-guide` (public like the tool list; a private app
shows it only to the callers the tool list is shown to).

## How tools get registered

There are two paths, both idempotent (re-registering replaces the app's tool set):

- **CLI apps** — `pas publish` reads the repo's `mcp.json` and calls
  `PUT /v1/apps/:appId/tools` (owner-authenticated).
- **Agent-built apps** — the Agent Teams **deploy stage** auto-registers the
  working tree's `mcp.json` after a green deploy (via an internal,
  `INTERNAL_TOKEN`-guarded endpoint), once the app's data plane exists. The Dev
  agent is instructed to author `mcp.json` for any app with `app.db` tables, so
  agent-built apps are MCP-callable **with no manual step**.

> If an app ships no `mcp.json`, nothing is registered (no-op). Removing the
> manifest and redeploying clears the app's **code-defined** tools. Endpoints
> created in the console (names starting `api_`) are stored separately and are
> never touched by a deploy; manage them in Console → Data → API. The `api_`
> prefix is reserved, and `mcp.json` tools may not use it.

### Staged until the app goes live (#428)

Registering an action does not, by itself, open it to the app's users. Each
code action is **staged** or **live** (`app_tools.state`).

- **Staged:** callable on `POST /v1/apps/:appId/actions/:name` only by the
  app's owner, its team members and platform admins, by session. Users,
  anonymous callers, personal app tokens and MCP `call_app_tool` get
  `403 action is staged`.
  - The app's worker (`PAS.actions`), its hooks and the scheduler are not
    affected. They do not use that route, so an app can be built and tested end
    to end before it goes live.
  - A staged public action is never served from the edge cache.
- **Live:** callable by anyone the action's own auth admits, as before.

An app is **live** when its worker is enabled, its go-live is recorded
(`app_go_live`: set by enabling the worker, by a promote or by a store listing,
never cleared by a deploy), or it already serves a live action. Every app that existed when
migration 0109 ran is recorded live, so clearing a live app's tools and
redeploying does not stage them (#429).

**What a deploy registers:**
- An action whose statements and access (`requires_auth`, `auth`, `callers`,
  `schedule`) are unchanged keeps its state. A description or param-doc edit
  is not a change.
- A new or changed action is live in a live app, and staged in one that is not.
- The registration result lists `staged: [...]` and warns with the count.
- Every action registered before #428 was migrated as live.

**Going live:**
- `POST /v1/apps/:appId/tools/promote` with `{ "names": ["list_items"] }`, or
  `{}` for every staged action. Owner or platform admin only. It answers
  `{ promoted, not_staged, staged_remaining }`. Once one action is live the app
  is live, so later deploys register new actions live.
- Enabling the app worker promotes every staged action.
- **A store listing is going live (#658).** An app listed in the public store
  (`proappstore.online/catalogue.json`) goes live automatically: every fifteen
  minutes the backend cron promotes the staged code actions of each listed app
  that has not gone live yet, and records it (`went_live_by = 'catalogue'`).
  It never demotes: a delisted app stays live. An unlisted app stays staged
  until its owner promotes it or enables its worker.

**Visibility:**
- `GET /v1/apps/:appId/tools` shows `state` to the team, and hides staged actions
  from everyone else.
- MCP `list_app_tools` marks the team's staged actions.

**Dry run.** `POST /v1/apps/:appId/actions/:name` with `"dry_run": true` (the
owner, team or a platform admin, by session) does everything a call does except
run it:
- It validates params, applies the auth and role gates, and binds the
  statement. A bad param is the same 400.
- It answers `{ "dry_run": true, "state": "staged", "rows": [] }` for a query
  and `{ …, "changes": 0 }` for a write.
- It never reaches the data worker.
- A verify action's dry run stops after the auth checks.
- Anyone else gets 403.

### Console-defined endpoints

A creator can also expose a **read** or **insert** action without writing SQL:
in the console, pick a table, columns, a scope (`own` rows, `all` rows behind an
app role, or `public`) and optional filters, sort and page size. The platform
reads the table schema from the app's data worker, generates the SQL (named
columns, `:params`, a literal `LIMIT`, `:__user_id` for own-rows scope) and
runs it through exactly the validators above before saving. The result is an
ordinary registered action: `POST /v1/apps/:appId/actions/api_…` and the
app-scoped MCP endpoint pick it up within a minute, and `GET /v1/apps/:appId/tools`
lists it with `source: "console"` (code tools read `source: "code"`). Routes:
`GET /v1/apps/:appId/endpoints`, `POST …/endpoints/preview`,
`PUT …/endpoints/:name`, `DELETE …/endpoints/:name` — owner session only,
every change audited, at most 30 per app.

## Calling an app's tools

Point app users at an app-scoped platform endpoint so their MCP client only sees
that app's tool set:

```json
{
  "mcpServers": {
    "crm": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.proappstore.online/mcp/apps/crm"]
    }
  }
}
```

### Personal app tokens (HTTP only)

Scripts and integrations call the same actions over plain HTTP with a
**personal app token** — a long-lived, per-user, per-app, revocable bearer:

```bash
curl -X POST https://api.proappstore.online/v1/apps/<appId>/actions/<name> \
  -H "Authorization: Bearer pas_at_…" -H "Content-Type: application/json" \
  -d '{"params":{"status":"open"}}'
```

A signed-in user mints one from the app (`app.tokens.create({ label,
expiresIn, access, actions })` in the SDK) or from the dashboard; the plaintext
is shown once and only its hash is stored. `access: "read"` may call `query`
actions only; `actions: [...]` limits the token to named actions. The lifetime is
required and capped — 90 days when minted from an app origin, a year from the
dashboard — and `GET /v1/me/tokens` lists every token a user holds across apps
so any of them can be revoked from a surface the app doesn't control.

The token runs as its user: `:__user_id` is injected and `auth.app_roles` are
checked exactly as for a session, but platform roles are fixed to `user`, so an
action gated on `auth.platform_roles` answers 403 for a token even when its
holder is a creator. Tokens work on the HTTP actions route **only** — never on
MCP (which authenticates with its own OAuth) and never on kv, storage or any
other platform route. Routes: `POST | GET /v1/apps/:appId/tokens`,
`DELETE …/tokens/:tokenId`, `GET /v1/me/tokens` (session only).

### Large manifests: progressive disclosure

Every tool a session registers is in the model's context on every call, and
tool selection degrades fastest among near-identical candidates (thirty
`list_*` tools differing by table). So an app-scoped session does not register
a large manifest whole (platform #117):

- **Below 40 KB** of `tools/list` (`PROGRESSIVE_DISCLOSURE_THRESHOLD_BYTES`,
  measured as the session publishes it — name, description, params; never SQL)
  every tool is registered directly, as before.
- **At or above 40 KB** the session registers a **resident core**: every
  tool marked `core: true` in `mcp.json` (never cut), then `get_*` /
  `count_*` reads, in manifest order, up to 10 tools in all — plus `list_app_tools` and
  `call_app_tool` **scoped to the app** (no `app_id` argument). Their
  descriptions state how many tools the app has and how many are pre-loaded.
  Every other tool is one `list_app_tools({})` away and is invoked by name with
  `call_app_tool({ tool, params })`, through the same executor, role checks,
  audit and read-only gate as a pre-loaded tool. Nothing is hidden, only
  deferred.

Registration reports the manifest's model-facing byte cost (`bytes`,
`estimatedTokens`) and warns above 50 KB, so the number is in the deploy log;
the session's own log line records the split and the bytes saved per call.
The core set is chosen without `listChanged` promotion on purpose: clients that
cache `tools/list` would not see a mid-session change, and the static core plus
discovery pair needs no client cooperation. To keep a tool resident on a large
app, mark it `core: true`; to shrink the payload, shorten descriptions.

### Budgeting for larger apps

A mature app can follow the registered-action model all the way — every
browser and MCP call an action, RBAC in the SQL, raw SQL team-only — without
running into a wall (platform #109). The limits, from soft to hard:

| Signal | Threshold | What happens | What to do |
|---|---|---|---|
| Byte cost warning | manifest model-facing payload > 50 KB | registration succeeds; the deploy log warns with `bytes` / `estimatedTokens` | shorten descriptions; mark the resident set `core: true` |
| Progressive disclosure | an app-scoped MCP session's `tools/list` ≥ 40 KB | the session pre-loads ≤ 10 core tools; the rest are reached through `list_app_tools` / `call_app_tool` | nothing — the split is automatic; use `list_app_tools({ filter })` to browse by group |
| Count warning | ≥ 400 tools | registration succeeds; the deploy log warns with the count, the cap and the headroom | consolidate near-duplicates, or ask for a higher cap (below) |
| Hard cap | > 500 tools | registration is refused; the deploy fails, naming both counts | consolidate, or ask for a higher cap before you need it |

Every warning is a line in `warnings[]` of the registration response; the app's
deploy workflow prints each as a `::warning::` annotation on the run, so the
team sees it on the push that crossed the line, not on the push that failed.

**Keep the manifest maintainable by grouping.** Name actions
`<domain>_<verb>_<object>` and keep one domain per prefix —
`tournament_list_pairings`, `tournament_set_result`, `puzzle_check_move`,
`staff_adjudicate_game`. The prefix is what a model (or a reviewer) browses
by: `list_app_tools({ filter: "tournament_" })` lists one group of a 500-tool
app instead of all of it, and a manifest reads as a table of contents. A
group that needs its own resident tools marks them `core: true` (every marked
tool stays resident, so mark only what is called by name). Consolidate near-duplicates before adding: one
`list_games` with optional `status` / `player_id` filters instead of one
action per column; one `set_game_result` with a validated `result` param
instead of three. Each consolidated action keeps the same guards — every
statement still scopes on `:__user_id` (or declares `caller_unscoped`),
every `:param` is declared, and the whole set is compiled against the live
schema at registration — so consolidation never trades safety for count.

**The extension path.** The 500 cap is an abuse bound, not a design target;
it was 120 until real CRM/ERP-shaped manifests crossed it (#116). When a
legitimate app nears it, open a platform issue with the numbers the deploy log
already prints (tool count, `bytes`, `estimatedTokens`), what the next feature
set adds, and which groups the manifest is organised into. Raising the cap is
one constant (`MAX_TOOLS_PER_APP`) plus the registration-timing regression
test that pins the cost of a full-size manifest, so it is a review, not a
project. Nothing else in the registration path is sized by the cap: the
validators, the `:__user_id` lint, the schema-coherence check and the
public-query constraints run per statement, and progressive disclosure keeps
MCP sessions the same size whatever the count.

Use the shared platform endpoint for ProAppStore builder/operator workflows
(platform, project and QA tools). It reaches app tools only through
`list_app_tools` / `call_app_tool`:

```json
{
  "mcpServers": {
    "proappstore": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.proappstore.online/mcp"]
    }
  }
}
```

On first connection, auth-capable clients such as `mcp-remote` receive an MCP
OAuth challenge and open a PAS browser confirmation page. The user chooses
GitHub or Google on that page, then completes sign-in in the browser. After the
OAuth flow completes, the client retries with an OAuth access token. The MCP
server maps that access token to a PAS session and the requested MCP resource.
On an app-scoped endpoint, only that app's tools are registered, alongside
`whoami` and `mcp_audit_log`. The shared `/mcp` endpoint registers no app
tools; `list_app_tools` and `call_app_tool` live there.

OAuth access tokens are bound to their requested MCP resource. A token minted
for `/mcp/apps/crm` is rejected on `/mcp` and on other app endpoints, forcing a
separate consent flow for each app or for platform-level operation.

Clients without a local browser use the approved [remote sign-in client](./mcp-remote-auth-client.md). Raw PAS session JWTs and personal app tokens are not accepted as MCP transport credentials. Tools use connection authentication; no credential is passed as a tool argument.

## What is allowed without auth

Unauthenticated access is limited to public protocol and documentation surfaces:

- Server health / landing text.
- OAuth discovery, dynamic client registration, and OAuth login start.
- Protected resource metadata and authorization server metadata.

MCP tools, including `list_app_tools` and `call_app_tool`, are authenticated
at the transport level so tool listing and tool calls are tied to a user.

## Security model

- **Authenticated by default.** App-data tools should require a PAS session
  unless they are deliberately public read-only queries.
- **SQL-only.** A tool can only run the parameterized statement, or declared
  batch of write statements, in its manifest against the app's own D1 — no
  arbitrary code, no cross-app access.
- **Parameterized.** All inputs bind as positional params; no string-built SQL.
- **Per-user scoped.** `:__user_id` + `requires_auth` keep a user's data scoped
  to them. Public tools cannot reference `:__user_id`.
- **SQL is not public.** `GET /v1/apps/:appId/tools` returns tool names,
  descriptions and params to any caller. `sql` / `statements` are returned
  only to the app's team (`requireAppAccess`, any team role). There is no
  cross-app listing: the former `GET /v1/tools` was retired (#193).
- **Role-aware before SQL.** Manifest `auth.platform_roles` and
  `auth.app_roles` are checked by the platform action executor (the live
  authority). The MCP server additionally pre-flights `auth.platform_roles` at
  the edge for a fast, clear rejection; `auth.app_roles` are *not* pre-checked
  there, because a session's per-app roles can lag a just-granted role, so the
  executor verifies those live against D1. Still check domain-specific row
  permissions in SQL.
- **Mutations are constrained** — `UPDATE`/`DELETE` require a `WHERE`; no DDL.

## Agent Skills

Workflows that drive these tools from an AI client are published as open
[Agent Skills](https://agentskills.io/specification) in the platform
repository under `skills/` — currently
[`create-proappstore-app`](https://github.com/proappstore-online/platform/blob/main/skills/create-proappstore-app/SKILL.md)
(gather inputs → `list_templates` → `provision_pas_app` dry-run → explicit
confirm → provision → verify) and
[`choose-proappstore-architecture`](https://github.com/proappstore-online/platform/blob/main/skills/choose-proappstore-architecture/SKILL.md)
(requirements → decision tables → unsupported needs → `sdk_reference` /
`recipe` verification → a bounded architecture decision citing the standard;
read-only) and
[`proappstore-auth-sessions-roles`](https://github.com/proappstore-online/platform/blob/main/skills/proappstore-auth-sessions-roles/SKILL.md)
(platform-cookie sessions, SDK sign-in/sign-out, app roles + manifest gates +
SQL scoping, permissions UI, negative tests; detects the auth anti-patterns;
read-only) and
[`proappstore-data-migrations-actions`](https://github.com/proappstore-online/platform/blob/main/skills/proappstore-data-migrations-actions/SKILL.md)
(store choice, additive migrations, registered actions with typed params and
magic params, SQL scoping, batches, idempotency, negative tests, migration and
deployment checks; detects cross-tenant access, guessed ids, replayable grants,
unsafe writes and drift; read-only) and
[`proappstore-publish-deploy`](https://github.com/proappstore-online/platform/blob/main/skills/proappstore-publish-deploy/SKILL.md)
(gates → inspect migrations and actions → preview → push to `main` →
`deploy_status` / `schema_status` / `list_app_tools` / `qa_list_runs` →
evidence bundle → `git revert` rollback; read-only plus `qa_run`) and
[`proappstore-upgrade-app`](https://github.com/proappstore-online/platform/blob/main/skills/proappstore-upgrade-app/SKILL.md)
(inventory → `list_templates` baseline → drift → staged plan; dry-run by
default, one reviewed stage per commit, product code never overwritten;
read-only) and
[`audit-proappstore-app`](https://github.com/proappstore-online/platform/blob/main/skills/audit-proappstore-app/SKILL.md)
(fetch `standard.json` → applicability → direct rules → one result per
clause → findings in the published contract → optional issue creation after
a duplicate check; read-only). They install as one portable plugin
([`plugin.json`](https://github.com/proappstore-online/platform/blob/main/plugin.json),
[`mcp.json`](https://github.com/proappstore-online/platform/blob/main/mcp.json),
and [`marketplace.json`](https://github.com/proappstore-online/platform/blob/main/marketplace.json));
the [Claude compatibility manifest](https://github.com/proappstore-online/platform/blob/main/.claude-plugin/plugin.json)
is retained for Claude Code.
Every skill is evaluated on every push — see the
[evaluation summary](./skills/evaluations.md) — and released through the
bundle gate (`skills/index.json` with checksums). Skills carry no credentials, call only a minimal allow-list of MCP
tools, and are validated by `test/skills.test.ts`.

## Limits & roadmap

- Tools are **SQL against the app's D1** and cannot call an external API.
  That's a deliberate, safe surface. Use `operation: "batch"` for atomic
  multi-statement writes. Business logic that needs to call out (a sync, a
  webhook handler, a server route) goes in an [app worker](./app-workers.md),
  which runs these same actions. App workers are a prototype, enabled per app
  by a platform admin.
- Existing agent-built apps register on their **next** deploy (or a `pas publish`).
- Coming next: richer (non-SQL) tool handlers and raw-SQL migration gates,
  alongside [agent customization](./agent-customization).
