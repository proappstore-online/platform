# ProAppStore MCP server

Remote MCP server for AI agents working with [ProAppStore](https://proappstore.online)
(PAS), the Pro app marketplace: build Pro apps (write files directly or drive the
autonomous Agent Teams loop), provision and deploy them, inspect deploys and D1
schema, author and run browser e2e flows, read the platform guide and SDK
reference, and reach any published app's registered data tools.

| | |
|---|---|
| Endpoint | `https://mcp.proappstore.online/mcp` (streamable HTTP) |
| Per-app endpoint | `https://mcp.proappstore.online/mcp/apps/<app_id>` — that app's own tools |
| Auth | OAuth 2.1 + PKCE (S256); trusted HTTPS client metadata or dynamic client registration |
| Discovery | [`server.json`](./server.json) (MCP registry manifest) · [`AGENTS.md`](./AGENTS.md) (rules for agents) · [`llms.txt`](./llms.txt) · [`CLAUDE.md`](./CLAUDE.md) (maintainer notes) · [`.well-known/oauth-authorization-server`](https://mcp.proappstore.online/.well-known/oauth-authorization-server) |
| Source | `packages/mcp` in [proappstore-online/platform](https://github.com/proappstore-online/platform); deploys on push to `main` |

## Connect

Claude Code:

```bash
claude mcp add proappstore -- npx mcp-remote https://mcp.proappstore.online/mcp
```

Codex:

```bash
codex mcp add proappstore --url https://mcp.proappstore.online/mcp
codex mcp login proappstore
```

Project-local `.mcp.json`:

```json
{
  "mcpServers": {
    "proappstore": { "command": "npx", "args": ["mcp-remote", "https://mcp.proappstore.online/mcp"] },
    "crm": { "command": "npx", "args": ["mcp-remote", "https://mcp.proappstore.online/mcp/apps/crm"] }
  }
}
```

Complete the browser OAuth flow (GitHub or Google, via PAS), then use `whoami`
to verify the intended account. All tools use connection authentication; never
copy credentials into a prompt or tool argument. Raw PAS session JWTs and personal
app tokens are not MCP credentials. Headless clients use
[`pas mcp-auth`](../../docs/mcp-remote-auth-client.md). Tokens are bound to the endpoint they were issued for: a token
for `/mcp/apps/crm` does not open `/mcp`.

### Connection versus plugin mention

Adding an MCP server enables tools; it does not create an `@proappstore` plugin
entry. Install and enable the general ProAppStore plugin separately to select it
in the plugin picker. A user-level MCP entry in `~/.codex/config.toml` works across
projects; a project-scoped config affects only that project. Restart the host or
open a fresh session after installation or a tool-catalogue update.

If tools are missing, check `codex mcp list`, run `codex mcp login proappstore` if
sign-in is required, and confirm `whoami`, `list_apps` and `list_templates`. An
app-scoped connection intentionally exposes only that app's actions and identity
helpers; connect to `/mcp` for the general platform tools.

### Protocol and token lifecycle

The official MCP SDK serves stateless Streamable HTTP. Every request rechecks its
OAuth access token, endpoint binding and current session; an old transport session
id never selects a previous identity. Browser origins are checked against the
server origin and `MCP_ALLOWED_ORIGINS`; standalone GET streams return 405.

OAuth state is held in the SQLite `OAuthState` Durable Object. Authorization-code
redemption, refresh rotation and revocation are serialized and strongly consistent.
Existing KV records remain a read-only migration source for at most 90 days;
consumed/deleted records are shadowed by durable tombstones without extending
legacy TTLs. KV still stores the redacted audit log.

Access tokens last up to 24 hours (shorter near a privileged sign-in expiry). Refresh tokens rotate with a 90-day inactivity window.
A retry within 30 seconds returns the same successor pair; reuse after that window
revokes the family. `/revoke` implements client-bound RFC 7009 revocation, and
app-scoped grants can also be revoked from the app's MCP settings. Privileged roles
still expire with the original sign-in session. OAuth responses are not cached.
CIMD is supported for `OAUTH_CIMD_HOSTS` (default ChatGPT and Claude); metadata is
fetched over HTTPS without credentials or redirects. Other clients use `/register`.

## Tools

87 tools on the shared endpoint (the count is pinned in `src/tool-count.ts` and
checked against `server.json` by `src/server-json.test.ts`). Tools marked
**confirm** refuse unless called with `confirm: true`; **dry_run** tools accept
`dry_run: true` to return the plan without changing anything.

### Connection

Managed test principals and bounded CI grants are available on the shared endpoint:
`list_test_principals`, `read_test_principal`, `create_test_principal`,
`update_test_principal`, `disable_test_principal`, `enable_test_principal`,
`list_principal_grants`, `read_oidc_session_grant`, `preview_principal_grant`,
`create_principal_grant`, `revoke_principal_grant`, and `list_test_principal_events`.
Mutation tools preview by default and require `confirm: true`; `dry_run: true`
always prevents application. Schemas are discoverable through `tools/list`.
Legacy user-backed grant tools remain available unchanged. See the
[Leads operational sequence](../../docs/managed-test-principals-mcp.md) for examples,
authorization, approval boundaries, and authenticated E2E verification.

| Tool | Description |
|---|---|
| `whoami` | The account this connection is authenticated as — uid, login, email, provider, platform roles, token expiry. |
| `mcp_audit_log` | Your recent MCP audit events (mutating calls, dry-runs, read-only denials), redacted, 90-day retention. |

### Platform

| Tool | Description |
|---|---|
| `list_apps` | List your published apps on ProAppStore. |
| `deploy_status` | Check the deploy status of a Pro app (last 5 GitHub Actions runs). |
| `schema_status` | Show an app's D1 migration status (#33) — recent deploy-time migration attempts and whether the latest one applied or FAILED. |
| `list_scheduled_runs` | List recent platform-scheduled registered-action runs for one app, including failures and the change count. Owner-only. |
| `list_templates` | List the approved ProAppStore app templates and the selection contract: id, purpose, supported categories, required SDK/CLI/Node, capabilities, sec… |
| `app_info` | Get info about any app on ProAppStore — live URL, repo, data worker, store listing. |
| `find_apps` | Read-only app directory (#424): every app you reach plus your drafts, searchable by id, name, live/store/repo URL or custom domain, filtered by lifecycle (`status`) and access; an exact id reports `yours` / `accessible` / `unclaimed` / `reserved` / `exists_inaccessible` (never the holder). `check_health` adds live `routeHealth` for the first 25 |
| `platform_guide` | Get the ProAppStore platform guide (skills.md) for AI-assisted development, plus current build-on-AppShell instructions. |
| `sdk_reference` | Quick reference for @proappstore/sdk. `shell`: wrap the app in `<AppShell app={app} nav={…}>` (a complete minimal app, how to add navigation). `components`: every UI component. Then the data APIs and hooks. |
| `recipe` | Get a pre-built code recipe for common PAS app patterns (CRUD list, forms, modals, maps, AI chat, notifications, etc.). |

### App data tools (any published app)

| Tool | Description |
|---|---|
| `list_app_tools` | One app's registered tools (names, reads/writes, descriptions; params on request). |
| `get_app_instructions` | An app's own instructions and prompts (read-only); call first when `list_app_tools` says the app ships a guide. |
| `call_app_tool` | Call one app's registered tool through the platform action executor (mutations audited; refused in read-only mode). |

An app's registered actions (`mcp.json`) are reached from the shared endpoint
with `list_app_tools(app_id)` → `call_app_tool(app_id, tool, params)`, or
directly on the app's own endpoint where they appear under their manifest names.
Execution always goes through the platform action executor, which enforces
`requires_auth` and the manifest's roles; the MCP layer never sees SQL. Large
manifests are exposed progressively (a core set stays resident; the rest is
found with `discover_tools` / `describe_tool` on the app endpoint).

### Project (build a PAS app over MCP)

| Tool | Description |
|---|---|
| `provision_pas_app` | Operator workflow: create or reuse a PAS app GitHub repo from template-app, configure deploy credentials/placeholders, provision platform infrastru… — **confirm**, **dry_run** |
| `provisioning_status` | Historical provisioning receipt plus timestamped current deployment and route health; read-only, with current ownership required for fresh diagnostics. |
| `scaffold_app` | Create a new PAS app. — **confirm**, **dry_run** |
| `write_file` | Create or overwrite a file in a PAS app's GitHub repo. |
| `read_file` | Read a file from a PAS app's GitHub repo. |
| `list_files` | List all files in a PAS app's GitHub repo. |
| `delete_file` | Delete a file from a PAS app's GitHub repo. — **confirm**, **dry_run** |
| `search_files` | Search for text across all files in a PAS app's GitHub repo. |
| `get_deploy_status` | Check the latest deploy status for a PAS app (GitHub Actions workflow runs). |
| `provision_app` | Provision platform resources for a PAS app (R2 route, D1 database, data worker). — **confirm**, **dry_run** |
| `publish_app` | Publish a PAS app to the storefront. — **confirm**, **dry_run** |
| `batch_write_files` | Write multiple files in a single commit to a PAS app's GitHub repo. |
| `add_marketing_site` | Add template-app's Astro marketing site to an existing app repo in one commit, never overwriting (= `pas marketing add`). `dry_run` previews. |

### Agent Teams (drive the autonomous build loop)

| Tool | Description |
|---|---|
| `create_app` | Create a new Agent Teams project (an app the AI team builds). |
| `list_projects` | List your Agent Teams projects (apps in progress). |
| `get_project` | Get one project's status (play state, cost, repo, etc.). |
| `build_knowledge_base` | Trigger the Architect to research the app (it has live web access) and write/refresh its Knowledge Base (KNOWLEDGE.md + docs/). |
| `chat_agent` | Send a message to a conversational agent. |
| `list_tickets` | List the project's tickets (the kanban) with status + assignee — use to watch the build loop progress. |
| `list_agents` | Show the project's agent team — each agent's identity, system prompt source, skills, and model (the resolved catalog). |
| `get_project_files` | List the project's working-tree files (and optionally read one). |
| `set_project_budget` | Set the project's monthly cost cap in USD (1–1000). |
| `set_project_running` | Play (start) or pause the autonomous build loop. |
| `run_tests` | Trigger a Playwright E2E test run for a project. |
| `set_model` | Set the AI model for a specific agent role (BA, Dev, or QA). |
| `add_ticket` | Add a ticket to the project's backlog directly (bypasses the PO chat). |
| `update_ticket` | Edit an existing backlog ticket's wording: its title and/or its description and reasoning (`rawIdea` — the full statement of what to build/fix and… |
| `write_project_files` | Directly write files into an Agent Teams project's working tree — agent-free build, for when YOUR client writes the code instead of the BYO-key age… |
| `delete_project_files` | Delete files from an Agent Teams project's working tree (agent-free). — **dry_run** |
| `deploy_project` | Deploy the project's current working tree with NO agent/LLM — pushes to GitHub and runs CI. — **dry_run** |

### Agent introspection

| Tool | Description |
|---|---|
| `agent_project_status` | Get the agent team's project status for an app — running/paused, monthly cost, budget cap. |
| `agent_board` | Full Kanban board — all tickets with status, assignee, iteration count, cost. |
| `agent_activity` | Activity log (audit trail) for an app's agent team. |
| `agent_ticket_detail` | One ticket's full conversation — all agent messages. |
| `agent_cost` | Cost breakdown for an app's agent team — per-role spend, token counts. |

### QA (browser e2e flows, platform-run)

| Tool | Description |
|---|---|
| `qa_list_flows` | List an app's browser e2e test flows. |
| `qa_save_flow` | Create or update ONE browser e2e test flow (owner only). |
| `qa_delete_flow` | Delete a browser e2e test flow (owner only). |
| `qa_run` | Queue headless browser test run(s) for an app on the platform (Cloudflare Browser Rendering). |
| `qa_list_runs` | List an app's recent test runs (status, steps passed/total, failed step + error, trigger). |
| `qa_run_artifacts` | List a run's screenshot artifacts (name, size). |
| `qa_flow_playwright` | Get a flow transpiled to a Playwright .spec.ts (for CI parity — run the same flow under Playwright). |
| `qa_mint_key` | Mint a scoped QA API key for an app (owner only). |

### Verified app email (owner; attest is platform admin)

| Tool | Description |
|---|---|
| `app_email_status` | An app's email setup: domains, identities, limits, usage. |
| `app_email_claim_domain` | Claim a domain (pending until an administrator attests it). |
| `app_email_declare_identity` | Declare a sender address on a claimed domain (owner or editor). |
| `app_email_approve_identity` | Approve an identity and choose `allow_external`. |
| `app_email_revoke_identity` | Revoke an identity. |
| `app_email_list_sends` | The platform's send records, newest first (owner or editor). |
| `app_email_list_suppressions` | Addresses suppressed after a hard bounce or complaint. |
| `admin_email_attest_domain` | Platform admin: attest or withdraw a domain; set the inbound copy-forward. |

### Admin console authoring (owner only)

| Tool | Description |
|---|---|
| `inspect_admin_console` | An app's stored `operator_view`, the actions it references, gaps against the current tools (`action_missing`, `wrong_operation`, …) and what renders per resource. |
| `list_admin_capabilities` | Resource kinds, column formats, action operations, limits (20 resources, 20 actions), features, the sensitive-field list and the JSON Schema of `operator_view`, including `admin_access`. |
| `preview_admin_console` | Dry-run a proposed `operator_view` (optionally with a proposed `tools` array) through the platform's own validator: tabs, columns, actions, the role access matrix, blocked fields. Stores nothing, reads no app data. |
| `propose_admin_update` | Validate a proposal without applying it: the platform validator's verdict, the normalized contract, and errors, warnings, missing requirements and security issues, each with a path. `validateAgainstActions: false` checks the structure only. |
| `validate_admin_security` | Security and compatibility checks: secret exposure, missing actions, destructive actions without `step_up`, audit/admin role errors, undefined roles, row-scoping smells in the referenced SQL. Returns `passesSecurityGates`. |
| `apply_admin_update` | **confirm**, **dry_run**. Validates against the repo's own `mcp.json` tools, refuses anything invalid or failing a security gate, commits one change to `mcp.json` (never `.github/`), then waits for the deploy and reports the registration status. The only writing tool in this group. |

### Ownership transfer and recovery (#423)

Every rule is the backend's (`/v1/apps/:appId/ownership`); ownership moves only when a recipient accepts or a platform admin approves, and every step lands in an append-only audit record both owners can read.

| Tool | Description |
|---|---|
| `ownership_status` | Your relationship to an app's ownership (owner, recipient, sender, requester, admin or none), open transfer/recovery requests you are party to, and the immutable audit record. Other parties appear by login only; a non-party never learns who the owner is. Read-only. |
| `request_ownership_transfer` | Owner offers the app to a verified PAS account (GitHub login, email or user id). Shows repository, route, data worker, deploy and billing implications first; `confirm: true` creates a 7-day pending request the recipient must accept — **confirm**, **dry_run** |
| `respond_ownership_transfer` | `accept` (needs `confirm`) or `decline` a transfer offered to you; `cancel` one you sent or a recovery request you filed; `escalate` a stuck transfer to a platform admin — **confirm** (accept), **dry_run** (accept) |
| `request_ownership_recovery` | A verified non-owner asks a platform admin to recover an app created under another sign-in, with evidence. Never moves ownership by itself; the owner is not told who asked |
| `resolve_ownership_request` | Platform admins: `approve` (needs `confirm`) or `reject` an escalated request with a required reason, recorded in the audit record. Never to yourself; refused if the owner changed since filing — **confirm** (approve) |

### OIDC e2e session grants (platform admin only)

These tools manage the narrow authorization that lets one GitHub Actions workflow mint a four-hour, non-admin creator session as a dedicated smoke account. The MCP OAuth session remains de-privileged: the backend permits these calls only when the valid caller is a configured immutable platform-admin ID and the request also carries the trusted MCP worker credential.

| Tool | Description |
|---|---|
| `list_oidc_session_grants` | List active and revoked grants, their exact repository/workflow/ref scope, target account and mint history. Read-only. |
| `create_oidc_session_grant` | Grant an existing GitHub or Google OAuth smoke account to one repository, optionally narrowed to a workflow, and a full git ref (default `refs/heads/main`) — **confirm**, **dry_run** |
| `revoke_oidc_session_grant` | Revoke a grant so future exchanges fail; already-minted short sessions expire normally — **confirm**, **dry_run** |

## Safety

- **Read-only mode** — `MCP_READ_ONLY=1` on the worker blocks every mutating tool (they throw, so a caller cannot misreport success); reads and dry-runs still work.
- **Audit** — every mutating call, dry-run and read-only denial is recorded per authenticated user, secrets redacted, 90-day retention; read your own trail with `mcp_audit_log`.
- **confirm / dry_run** — as marked above.
- **Ownership** — project tools verify you own the app; loop, agent and QA tools forward your token and the platform enforces ownership.
- **Structured errors** — failures return `isError: true` (thrown errors via the SDK, explicit returns via `errText`), so an agent never has to parse text to notice one.
- Rate limit on `POST /register` (20/hour/IP). Full model: [`CLAUDE.md`](./CLAUDE.md#security--safety-model).

## Related

- App-side manifest and calling conventions: https://docs.proappstore.online/mcp-app-tools/
- Platform guide for building apps: https://proappstore.online/skills.md
- Personal app tokens for plain HTTP (not MCP): https://docs.proappstore.online/mcp-app-tools/#personal-app-tokens-http-only
