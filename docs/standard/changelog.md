---
description: "Track versioned changes to the Application Standard and find the governance rules for documenting clause updates."
---

# Standard changelog

Part of the [Application Standard](./index.md). One entry per version, newest
first; the [changelog policy](./governance.md#changelog-policy) defines the
sections.

## 1.15

Whole-account deletion by the platform (#731).

- **Added** — none.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — PAS-OPS-017's rationale no longer says the platform cannot
  delete an account: support runs a whole-account deletion on request. It
  cannot reach an app's own D1 database, so the app's deletion duty is
  unchanged.

## 1.14

A declared table rebuild in `migrations.json` (#701).

- **Added** — none.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — PAS-DATA-002's enforcement line and recommended
  implementation name the declared table rebuild, the one way to widen a
  `CHECK` constraint: the app gives the new `CREATE TABLE`, the platform
  copies every row, drops and renames in one transaction, and refuses a
  definition that drops or retypes a column.

## 1.13

D1's per-statement limits on registered actions (#571).

- **Added** — PAS-DATA-023: every registered statement binds at most 100
  parameters and has at most 5 terms in one compound SELECT, the limits D1
  enforces and local SQLite does not. Registration refuses a new or changed
  action over either and warns for one registered unchanged; the
  `mcp-d1-limits` compliance check warns in `pas check`. Apps should run their
  registered statements on Miniflare's D1 in tests.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — PAS-DATA-002's enforcement line lists every refusal of the
  migration lint (upserts, `INSERT OR REPLACE`, `DROP COLUMN`, `TEMP` objects,
  non-fts5 virtual tables, `_pas_*` writes) and the allowed backfill `UPDATE`.

## 1.12

Intentional offline content and safe local work (#520–#524, [ADR-012](../adr/012-offline-content.md)).

- **Added** — none.
- **Changed** — PAS-DATA-020 distinguishes session-bound query caches from
  explicitly scoped local authored content and deliberate downloads; owner
  isolation, access checks, retention, export and deletion remain required.
  PAS-UI-018 permits safe checkpoint/prompt update strategies and on-demand
  immutable model downloads while retaining authentication/API exclusions.
  PAS-UI-019 permits functional offline local screens and requires visible,
  idempotent synchronization instead of claiming an online-only banner is
  sufficient for every app. PAS-UI-021 budgets the aggregate initial JavaScript graph at 300 KiB gzip and each lazy asset at 25 MiB raw, preventing chunk splitting from bypassing startup limits. These four clauses now carry Since 1.12.
- **Withdrawn** — none.
- **Editorial** — the offline SDK guide and executable reference fixture define
  what browser automation proves and what still requires device/model testing.

## 1.11

Tailwind on PAS tokens becomes the one styling model for React apps (#491,
[ADR-011](../adr/011-tailwind-on-pas-tokens.md)).

- **Added** — none.
- **Changed** — PAS-STACK-001 no longer says a React app MAY use any UI
  framework: a React app MUST style with Tailwind 4 utilities on the PAS design
  tokens, and apps not on Tailwind are outside the `css-discipline` check.
  PAS-STACK-022 adds the three-layer rule (components, then Tailwind utilities
  on token colours, with `index.css` holding only tokens and base layers) and
  names the *CSS discipline* check as its enforcement. That check ships as a
  warning first and becomes a failure after the fleet rollout (epic #496).
  Both clauses' *Since* line is now 1.11.
- **Withdrawn** — none.
- **Editorial** — the stack table row for the toolchain reads Required for React
  apps. App branding is stated plainly: it lives in the values of the PAS
  tokens, and migrating changes how they are used, never what they are set to.

## 1.10

Documentation reconciliation, 25 October 2026 (#485).

- **Added** — none.
- **Changed** — none; existing conformity requirements are retained.
- **Withdrawn** — none.
- **Editorial** — PAS-OPS-003 and PAS-OPS-006 now describe the shipped
  keyless e2e session flow and MCP grant management, rather than presenting
  #146 as future work. Existing fixture-session migration requirements are
  retained; automatic grants for every new app remain #462. Version checks now
  compare numeric components, and historical archetype evidence retains its
  original audited version instead of being relabelled as a new audit.

## 1.9

Documentation sweep for the upgraded ProShell (#238).

- **Added** — none.
- **Changed** — PAS-STACK-022 and PAS-UI-001 no longer require a visible
  ProAppStore link, wordmark, advertising or URL. The `store-link` compliance
  check is removed. New templates use `ProShell branding="app"`; the SDK keeps
  its legacy platform attribution as the backwards-compatible default, with
  `branding="platform"` as an explicit opt-in.
- **Withdrawn** — none.
- **Editorial** —
  - PAS-STACK-022: the recommended implementation and conforming example
    wrap the whole app in ProShell with `nav`, and import it from
    `@proappstore/sdk`. The old example imported it from
    `@proappstore/sdk/ui`, which does not export it. Components and hooks are
    placed inside the shell.
  - PAS-UI-001: the recommended implementation leads with
    `<ProShell app={app} nav={…}>`, uses `renderTopbar` for custom chrome, and
    puts the components in screens. The evidence note says the banned token
    aliases remain only in apps scaffolded before `template-app` `1297e90`.
  - The known scaffold defects table gains a Status column. The viewport,
    theme-key and token-alias defects are fixed in `template-app` `1297e90`
    (#239) but remain in older apps.

## 1.8

ProShell resilience and feedback layer (#236).

- **Added** — none.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** —
  - PAS-UI-003: the recommended implementation and example use `PageHeader`
    for the single `h1`, and `useDocumentTitle` or a nav item's `title` for
    the per-route title. They point to ProShell's built-in skip link to
    `<main id="main">`. The rationale no longer says the shell lacks `<nav>`.
  - PAS-UI-011: ProShell's Suspense spinner and error boundary are noted as
    the screen-level floor, not a replacement for per-query states.
  - PAS-UI-019: the shell's offline banner and `useOnline()` are noted.
  - The SDK components table adds what ProShell now provides (skip link,
    error boundary, Suspense, toast region, offline banner, route titles,
    scroll and focus handling on client-side navigation) and adds rows for
    `PageHeader`, `useDocumentTitle` and `useOnline`.
  - The rules are unchanged.

## 1.7

Built-in main navigation in ProShell (#235).

- **Added** — none.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — PAS-UI-003: the recommended implementation and conforming
  example now declare the app's screens with ProShell's `nav` prop, which
  renders the `<nav aria-label="Main">` landmark (with `aria-current="page"`, a
  keyboard-operable menu button below 640 px and 44 px targets). They no longer
  place navigation inside the shell's children. The rule is unchanged. The
  SDK components table records that ProShell now provides the landmark when
  `nav` is declared.

## 1.6

Tenant-scoped roles (#212).

- **Added** — none.
- **Changed** — PAS-STACK-014: `app.roles` is required for **app-wide**
  roles; a role **scoped to a tenant row** (organisation, company, workspace,
  project) MAY live in the app's own `<tenant>_members.role` column when
  (a) every dependent statement checks it in SQL against `:__user_id`,
  (b) only an owner/admin of the same tenant, or a server row such as an
  invite in the same batch, writes it, (c) the last owner cannot be demoted,
  removed or leave, and (d) the README documents it; a role column the client
  can set directly still fails. Tests gained the tenant-isolation, member-
  cannot-write-a-role and last-owner cases. PAS-AUTH-013: tenant-scoped roles
  held under those conditions count as app roles; the prohibition on team and
  platform roles is unchanged.
- **Withdrawn** — none.
- **Editorial** — the architecture, auth and data-migration skills cite
  PAS-STACK-014 for the tenant-role pattern.

## 1.5

Testing, deployment, and operations (chapter `OPS`).

- **Added** — PAS-OPS-001 to PAS-OPS-020: test suites in CI (001), negative
  authorization and tenant-isolation tests (002), live sign-in/sign-out/
  custom-domain/rooms/storage flows (003), CI gates (004), keyless deploy and
  required evidence (005), secrets (006), dependency and vulnerability policy
  (007), forward-only schema (008), code rollback (009), post-deploy smoke
  (010), logs without credentials or personal data (011), monitoring and
  error states (012), rate limits (013), recovery without app-facing backups
  (014), incident evidence within retention windows (015), data minimisation
  (016), retention and deletion — including that `deleteAccount()` is not
  account deletion (017), telemetry disclosure (018), the human operational
  checklist (019), the deployment evidence bundle (020). Plus the governing
  rule that passing tests never evidence production security, a
  verification-class table, and a platform-provides / app-must-add table.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — PAS-DATA-014 now names the platform's `verify` actions
  (a scoped read, a platform-vetted verifier such as `chess.replay`, a write
  guarded on the verdict) as the trusted path for logic SQL cannot express;
  the clause's rule is unchanged (no app-owned Worker, no trusted client
  claims). PAS-DATA-017 and PAS-OPS-013 limits corrected: rooms have
  no per-app room cap and no LRU (the previously published "64 rooms/app" was
  never enforced); a full room closes the 33rd join with code 4429
  `room_full`, and a room with live peers is never evicted. Machine-readable
  and AI-friendly forms published alongside the HTML (no clause changes, so no version bump): `standard.json` (generated
  from the markdown by `scripts/build-standard-data.mjs`, validated by
  `standard.schema.json`), `finding.schema.json` with
  `examples/audit.example.json`, `llms-full.txt`, `llms.txt` (site and
  standard), the `audit-instructions` page, and the *Standard finding* GitHub
  issue form in the platform repository. Compliance checks now carry stable
  ids and cite clauses (`pas check`, `--json`, the publish gate); the map is
  published as `compliance-checks.json` and the audit model gained an
  *Automation levels* section stating the limits of automated compliance.

## 1.4

UI, browser security, and PWA (chapter `UI`).

- **Added** — PAS-UI-001 to PAS-UI-023: SDK components and design tokens
  (001), dark mode via `data-theme` and `stores-theme` (002), landmarks and
  headings (003), accessible names and labels (004), keyboard operability
  (005), colour contrast (006), zoom never blocked — `user-scalable=no`
  flagged (007), viewport meta and supported viewports (008), 360 px layout,
  overflow and touch targets (009), safe areas and `svh`/`dvh` (010),
  loading/empty/error states (011), platform security headers as the floor
  (012), stricter per-app CSP (013), no HTML sinks (014), URL and redirect
  validation (015), uploads and content types (016), framing (017),
  service-worker cache and session isolation (018), offline behaviour (019),
  installability (020), bundle budget and no source maps (021), dependency
  hygiene (022), human browser verification (023). Plus the compliance-check
  → clause map with what the scanner cannot prove, the known scaffold
  defects table, the security-versus-quality split, and the SDK component
  accessibility table. Every clause carries a **Kind** line.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — `ui.md` (capability page) token table replaced: the
  purple/slate aliases (`--bg`, `--surface`, `--border`, …) are gone in
  favour of the canonical token names from `DESIGN-SYSTEM.md` (`--paper`, `--panel`, `--panel-alt`, `--line`, `--line-strong`); values unchanged.

## 1.3

Data, actions, and Workers (chapter `DATA`).

- **Added** — PAS-DATA-001 to PAS-DATA-022: schema conventions (001),
  additive named migrations (002), actions not raw SQL (003), explicit
  minimal auth metadata (004), declared bound parameters (005), server-owned
  magic parameters (006), SQL row scoping for users/projects/orgs/tenants
  (007), write invariants and server-derived grants (008), atomic batch
  actions (009), bounded cursor pagination (010), public queries (011),
  exports/search/stats and `caller_unscoped` (012), store selection (013),
  static apps and platform-provisioned data workers (014), same-zone service
  bindings (015), data-worker boundaries (016), rooms as untrusted ephemeral
  fan-out (017), idempotent writes (018), background work without cron (019),
  caches bound to the session (020), surfaced failures (021), cross-tenant
  negative tests (022). Plus the store decision table and the
  `mcp.json` / `migrations.json` audit procedure.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — none.

## 1.2

Identity, sessions, and permissions (chapter `AUTH`).

- **Added** — PAS-AUTH-001 to PAS-AUTH-020: platform-cookie mode (001), no
  app-managed session storage with a direct `pas:session` audit rule (002),
  SDK-only auth flows and no `app.auth.token` coupling (003), platform
  providers and provisioned credentials (004), hydration (005), expiry and
  401 handling (006), sign-out and recovery (007), authorization lookups fail
  visibly (008), CSRF via same-origin mediation (009), return URLs (010),
  custom domains (011), no app cookies (012), app roles not team/platform
  roles (013), membership is not a role (014), least privilege (015),
  fail-closed server authorization (016), app-defined roles (017),
  permissions administration UI (018), privileged operations (019),
  human-only production verification (020). Plus the weakness-class table
  from the Chess Academy migration.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — `auth-session-model.md` and `sdk-overview.md` now state the
  hosted-app recommendation (platform-cookie) and the current fleet status
  rather than presenting cookie mode as an experiment.

## 1.1

Stack and platform-service decision guidance (chapter `STACK`).

- **Added** — PAS-STACK-001 to PAS-STACK-024: toolchain and scaffold (001),
  SDK-only platform access (002), single `initPro` with platform-cookie auth
  (003), CLI-managed lifecycle (004), keyless deploy workflow (005), platform
  identity (006), registered actions (007), `migrations.json` (008), KV (009),
  counters (010), tenant scoping (011), storage (012), rooms (013), roles
  (014), secrets and proxy (015), AI (016), maps (017), notifications (018),
  email/SMS/webhooks (019), platform subscription (020), logs and no trackers
  (021), SDK UI and tokens (022), MCP via the same manifest (023), no
  substitute dependencies (024). Plus the required/optional stack table, the
  service-selection table and the app-architecture decision tree.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — none.

## 1.0

Foundation release. Defines the [audit model](./audit-model.md), the
[chapter taxonomy, clause ID grammar, normative keywords, clause template,
versioning and withdrawal rules](./governance.md), and the six chapter pages.

- **Added** — none. Chapters are published without clauses in this version;
  clauses are added in subsequent minor versions.
- **Changed** — none.
- **Withdrawn** — none.
- **Editorial** — initial publication.
