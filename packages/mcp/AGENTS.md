# Agent Instructions — ProAppStore

Use ProAppStore **only** through the configured MCP server.

```
Endpoint: https://mcp.proappstore.online/mcp
Per app:  https://mcp.proappstore.online/mcp/apps/<app_id>
```

## Rules

- Do not call the REST API (`api.proappstore.online`) directly; do not drive the console or dashboard UI.
- Start by inspecting the tools you have (`whoami` tells you who you are and what roles you hold).
- Prefer read-only tools (`app_info`, `list_files`, `read_file`, `deploy_status`, `schema_status`, `list_tickets`, `qa_list_runs`) unless the task requires a change.
- Preview before committing: every expensive or irreversible tool accepts `dry_run: true` and returns the plan. Then call it for real.
- Destructive, public-facing or infrastructure tools need `confirm: true` — `provision_pas_app`, `scaffold_app`, `provision_app`, `publish_app`, `delete_file`. Ask the user before passing it.
- Never paste tokens, secrets or API keys into tool arguments. Every tool uses the authenticated connection; vaulted keys stay on the platform.
- A failure comes back with `isError: true`; treat it as a failure even if the text looks informative.
- You act as the authenticated account. If `whoami` is not the person you expect, stop.
- Build every app's UI on AppShell. Wrap the whole app in `<AppShell app={app} nav={[…]}>` first, with every screen in `nav`: the shell renders the `<nav aria-label="Main">`. Build the screens from the SDK components; don't hand-roll a header, navbar or profile menu. `sdk_reference` with feature `shell` gives a complete minimal app; feature `components` lists every component.

## Setup

Claude Code:

```bash
claude mcp add --transport http --scope user proappstore https://mcp.proappstore.online/mcp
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
    "proappstore": { "command": "npx", "args": ["mcp-remote", "https://mcp.proappstore.online/mcp"] }
  }
}
```

## Capabilities

| Group | Tools | Notes |
|---|---|---|
| Identity | `whoami`, `mcp_audit_log` | who you are; what you did |
| Platform | `list_apps`, `find_apps`, `app_info`, `deploy_status`, `schema_status`, `list_templates`, `platform_guide`, `sdk_reference`, `recipe` | reads; `platform_guide` + `sdk_reference` + `recipe` are the docs you should consult before writing app code |
| App data | `list_app_tools`, `call_app_tool` | any published app's registered actions, executed by the platform with the app's own auth rules |
| Project | `provision_pas_app`, `scaffold_app`, `write_file`, `batch_write_files`, `add_marketing_site`, `read_file`, `list_files`, `search_files`, `delete_file`, `get_deploy_status`, `provision_app`, `publish_app` | build an app yourself: files commit to `main` and deploy keylessly |
| Agent Teams | `create_app`, `list_projects`, `get_project`, `build_knowledge_base`, `chat_agent`, `list_tickets`, `add_ticket`, `update_ticket`, `list_agents`, `get_project_files`, `write_project_files`, `delete_project_files`, `deploy_project`, `set_project_budget`, `set_project_running`, `set_model`, `run_tests` | an AI team (PO / BA / Dev / QA) builds the app; you steer it or write the tree yourself |
| Agent introspection | `agent_project_status`, `agent_board`, `agent_activity`, `agent_ticket_detail`, `agent_cost` | read-only views of a team's work and spend |
| QA | `qa_list_flows`, `qa_save_flow`, `qa_delete_flow`, `qa_run`, `qa_list_runs`, `qa_run_artifacts`, `qa_flow_playwright`, `qa_mint_key` | browser e2e flows stored on the platform and run headlessly after every deploy |
| Admin console | `inspect_admin_console`, `list_admin_capabilities`, `preview_admin_console`, `propose_admin_update`, `validate_admin_security`, `apply_admin_update` | inspect an app's `operator_view`, learn what it may contain, preview / propose / security-check a proposal; `apply_admin_update` (confirm, dry_run) commits it to `mcp.json` and reports the registration |
| Ownership | `ownership_status`, `request_ownership_transfer`, `respond_ownership_transfer`, `request_ownership_recovery`, `resolve_ownership_request` | see who owns an app from your side; offer it, accept/decline/cancel/escalate a transfer, ask an admin to recover an app made under another sign-in; admins resolve. Other parties by login only |

## Workflow recipes

### Build a Pro app yourself

```
1. list_templates              — pick the template (default: template-app)
2. provision_pas_app           — dry_run: true first, then confirm: true
3. list_files / read_file      — read the scaffold (web/src/App.tsx, mcp.json, migrations.json)
4. sdk_reference               — feature 'shell' first: wrap the app in <AppShell app={app} nav={…}>; then 'components', and recipe
5. batch_write_files           — write; each commit deploys (migrations → actions → R2)
6. deploy_status / schema_status — confirm the deploy and the D1 migrations
7. qa_save_flow + qa_run       — add a browser flow; it reruns after every deploy
```

### Let the Agent Team build it

```
1. create_app                  — a project with a slug
2. build_knowledge_base        — the Architect researches and writes KNOWLEDGE.md
3. chat_agent thread:'build'   — tell the PO what to build; it files tickets
4. set_project_budget          — cap monthly spend
5. set_project_running true    — play; watch with list_tickets / agent_board / agent_cost
6. get_project / deploy_status — the deploy stage registers mcp.json automatically
```

### Use an app's data

```
1. list_app_tools app_id       — what the app exposes (reads vs writes)
2. call_app_tool app_id tool   — runs as you; mutations are audited and refused in read-only mode
   (or connect to /mcp/apps/<app_id> and call the tools by name)
```

## Not supported

- **No per-app tools on `/mcp`.** The shared endpoint has a fixed tool set; app tools live on `/mcp/apps/<app_id>` or behind `call_app_tool`.
- **OAuth access tokens expire within 24 hours** but auto-renew via the `refresh_token` issued alongside them (30-day sliding window by default; rotates on every use); a 30-second retry returns the same rotation. Reuse after that window revokes the family. Clients can revoke through `/revoke` (RFC 7009); app grants are also revocable through app settings. A lost or revoked grant needs a new browser sign-in.
- **No delegated or third-party scopes** — every caller is the owner/operator of what they touch (single-admin model); there is no read/write/destructive scope taxonomy. Ownership is enforced per call instead.
- **No raw SQL, no secrets, no billing.** Data goes through registered actions; keys stay in the platform vault; platform payments (10% fee per transaction) are the only billing.
- **Rate limiting** applies to `POST /register` only, not to tool calls.
- **MCP tokens are not API tokens.** For plain HTTP scripts use a personal app token (`pas_at_…`) on the actions route; it is never accepted by MCP, and MCP tokens are never accepted by the REST API.

## Discovery

- `server.json` — registry manifest (tool list kept in sync with the server by test)
- `README.md` — connect + tool tables
- `llms.txt` — short index for LLM crawlers
- `CLAUDE.md` — maintainer notes and the full security model
- `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource[/mcp/apps/<app_id>]` — OAuth discovery, live
