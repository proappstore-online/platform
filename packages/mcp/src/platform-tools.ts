/**
 * Platform-info MCP tools — list_apps, deploy_status, app_info,
 * platform_guide, sdk_reference, recipe. (App-tool discovery — list_app_tools /
 * call_app_tool — lives in tool-loader.ts, #157.)
 *
 * Registers the static (non project-building, non app-data) tools on the
 * MCP server.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Env } from "./env.js";
import { getDeployStatus, pasApi } from "./api-helpers.js";
import { BUILD_WITH_APPSHELL, buildSdkReferenceSections } from "./sdk-reference.js";
import { getRecipe } from "../../agent-teams/src/recipes.js";
import { TEMPLATE_CATALOGUE, DEFAULT_TEMPLATE_ID, TEMPLATE_CATALOGUE_VERSION } from "@proappstore/build-core";
import { errText } from "./errors.js";

const APP_ID = z.string().max(58).regex(/^[a-z][a-z0-9-]*$/);

export function registerPlatformTools(server: McpServer, env: Env, getConnectionToken: () => string | null = () => null) {
  const requireToken = () => getConnectionToken();
  // ── list_apps ──────────────────────────────────────────────
  server.tool(
    "list_apps",
    "List apps owned by or shared with the authenticated PAS account. Uses connection authentication; never supply credentials.",
    {},
    async () => {
      const token = requireToken();
      if (!token) return errText("Authentication required: reconnect the PAS MCP server.");
      const data = (await pasApi(env.API, env.API_BASE, "/v1/apps", token)) as {
        apps?: Array<{ id: string; name: string; category: string | null; description: string | null }>;
        error?: string;
      };
      if (data.error) return errText(`Error: ${data.error}`);
      const apps = data.apps ?? [];
      if (apps.length === 0) return { content: [{ type: "text" as const, text: "No apps yet. Use `pas create my-app` to get started." }] };
      const lines = apps.map(
        (a) => `- **${a.name}** (${a.id}) — ${a.description || a.category || "no description"}\n  Live: https://${a.id}.proappstore.online | Repo: https://github.com/${env.GITHUB_ORG}/${a.id}`
      );
      return { content: [{ type: "text" as const, text: `${apps.length} app(s):\n\n${lines.join("\n")}` }] };
    }
  );

  // ── deploy_status ──────────────────────────────────────────
  server.tool(
    "deploy_status",
    "Check the deploy status of a Pro app (last 5 GitHub Actions runs).",
    { app_id: APP_ID.describe("App ID (e.g. 'meetup', 'kanban')") },
    async ({ app_id }) => {
      const runs = await getDeployStatus(env.GITHUB_ORG, app_id, env.GITHUB_TOKEN);
      if ("error" in runs) return errText(`Error: ${(runs as { error: string }).error}`);
      if ((runs as Array<unknown>).length === 0)
        return { content: [{ type: "text" as const, text: `No workflow runs found for ${app_id}.` }] };
      const lines = (runs as Array<{ name: string; status: string; updatedAt: string; sha: string; url: string }>).map(
        (r) => `- ${r.status === "success" ? "✅" : r.status === "failure" ? "❌" : "⏳"} ${r.name} (${r.sha}) — ${r.updatedAt}\n  ${r.url}`
      );
      return { content: [{ type: "text" as const, text: `Deploy history for **${app_id}**:\n\n${lines.join("\n")}` }] };
    }
  );

  // ── schema_status ──────────────────────────────────────────
  server.tool(
    "schema_status",
    "Show an app's D1 migration status (#33) — recent deploy-time migration attempts and whether the latest one applied or FAILED. Surfaces schema drift instead of it being silent. Owner-only; uses connection authentication.",
    { app_id: APP_ID.describe("App ID (e.g. 'chess-academy')") },
    async ({ app_id }) => {
      const token = requireToken();
      if (!token) return errText("Authentication required: reconnect the PAS MCP server.");
      const data = (await pasApi(env.API, env.API_BASE, `/v1/apps/${app_id}/schema-status`, token)) as {
        hasUnresolvedFailure?: boolean;
        last?: { source: string; status: string; applied: string[]; already: string[]; detail: string | null; ranAt: number } | null;
        history?: Array<{ source: string; status: string; applied: string[]; ranAt: number; detail: string | null }>;
        error?: string;
      };
      if (data.error) return errText(`Error: ${data.error}`);
      const history = data.history ?? [];
      if (history.length === 0) {
        return { content: [{ type: "text" as const, text: `No migration attempts recorded for **${app_id}** yet (app may predate migrations.json or have no database).` }] };
      }
      const header = data.hasUnresolvedFailure
        ? `⚠️ **${app_id}** has an UNRESOLVED migration failure — the latest deploy's schema did not apply:\n   ${data.last?.detail ?? ""}`
        : `✅ **${app_id}** schema is current (latest migration applied).`;
      const lines = history.map((h) => {
        const when = new Date(h.ranAt).toISOString();
        const icon = h.status === "applied" ? "✅" : "❌";
        const applied = h.applied.length ? ` applied [${h.applied.join(", ")}]` : "";
        const detail = h.detail ? ` — ${h.detail}` : "";
        return `- ${icon} ${when} (${h.source})${applied}${detail}`;
      });
      return { content: [{ type: "text" as const, text: `${header}\n\n${lines.join("\n")}` }] };
    }
  );

  // ── list_scheduled_runs (#123) ─────────────────────────────
  server.tool(
    "list_scheduled_runs",
    "List recent platform-scheduled registered-action runs for one app, including failures and the change count. Owner-only.",
    {
      app_id: APP_ID.describe("App ID (e.g. 'chess-academy')"),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum history rows (default 50)"),
      status: z.enum(["due", "claimed", "succeeded", "failed"]).optional().describe("Optional run status filter"),
    },
    async ({ app_id, limit, status }) => {
      const token = requireToken();
      if (!token) return errText("Authentication required: reconnect the PAS MCP server.");
      const query = new URLSearchParams();
      if (limit !== undefined) query.set('limit', String(limit));
      if (status) query.set('status', status);
      const suffix = query.size ? `?${query}` : '';
      const data = (await pasApi(env.API, env.API_BASE, `/v1/apps/${app_id}/scheduled-runs${suffix}`, token)) as {
        runs?: Array<{ action_name: string; due_at: number; status: string; changes: number | null; error: string | null; finished_at: number | null }>;
        error?: string;
      };
      if (data.error) return errText(`Error: ${data.error}`);
      const runs = data.runs ?? [];
      if (!runs.length) return { content: [{ type: "text" as const, text: `No scheduled-action runs recorded for **${app_id}**.` }] };
      const lines = runs.map((run) => {
        const when = new Date(run.due_at).toISOString();
        const outcome = run.status === 'succeeded' ? '✅' : run.status === 'failed' ? '❌' : '⏳';
        const detail = run.error ? ` — ${run.error}` : run.changes !== null ? ` — ${run.changes} change(s)` : '';
        return `- ${outcome} ${when} **${run.action_name}** (${run.status})${detail}`;
      });
      return { content: [{ type: "text" as const, text: `Scheduled runs for **${app_id}**:\n\n${lines.join("\n")}` }] };
    },
  );

  // ── list_templates ─────────────────────────────────────────
  // #178: read-only discovery of the approved-template catalogue for the
  // create-app workflow. No auth, no side effects; the same data is public at
  // https://docs.proappstore.online/templates/catalogue.json.
  server.tool(
    "list_templates",
    "List the approved ProAppStore app templates and the selection contract: id, purpose, supported categories, required SDK/CLI/Node, capabilities, security/compliance status, maintainer, reviewed source commit, deprecation state, and which one is the default. Use before provision_pas_app; pass the template id as template_repo.",
    { include_deprecated: z.boolean().optional().describe("Include deprecated and withdrawn templates. Default false.") },
    async ({ include_deprecated }) => {
      const templates = TEMPLATE_CATALOGUE.filter((t) => include_deprecated || t.status === "approved");
      const lines = [
        `# Approved templates (catalogue v${TEMPLATE_CATALOGUE_VERSION}) — default: ${DEFAULT_TEMPLATE_ID}`,
        "Selection contract: unknown/withdrawn templates are rejected by provisioning; deprecated ones proceed with a warning; omit the template to get the default. The exact source commit copied is recorded on the app (apps.template_rev).",
        "Public copy: https://docs.proappstore.online/templates/catalogue.json · guide: https://docs.proappstore.online/templates/",
        "",
      ];
      for (const t of templates) {
        lines.push(
          `## ${t.id}${t.default ? " (default)" : ""} — ${t.title} [${t.status}]`,
          `- repo: ${t.repo}@${t.ref} · reviewed source commit: ${t.release.source_commit} (${t.release.version})`,
          `- purpose: ${t.purpose}`,
          `- categories: ${t.supported_categories.join(", ")} · requires: sdk ${t.requires.sdk}; cli ${t.requires.cli}; node ${t.requires.node}; pnpm ${t.requires.pnpm}`,
          `- capabilities: ${t.capabilities.join(", ")}`,
          `- security/compliance: ${t.security_compliance.status} ${t.security_compliance.reviewed_at}; known deviations: ${t.security_compliance.known_deviations.join(", ") || "none"} — ${t.security_compliance.notes}`,
          `- maintainer: ${t.maintainer.org} (${t.maintainer.contact}) · preview: ${t.preview.docs}`,
          t.deprecation ? `- DEPRECATED since ${t.deprecation.since}: ${t.deprecation.reason}${t.deprecation.replaced_by ? ` → ${t.deprecation.replaced_by}` : ""}` : "",
          "",
        );
      }
      return { content: [{ type: "text" as const, text: lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n") }] };
    }
  );

  // ── app_info ───────────────────────────────────────────────
  server.tool(
    "app_info",
    "Get info about any app on ProAppStore — live URL, repo, data worker, store listing.",
    { app_id: APP_ID.describe("App ID (e.g. 'meetup', 'kanban')") },
    async ({ app_id }) => {
      const domain = "proappstore.online";
      const org = env.GITHUB_ORG;
      const liveUrl = `https://${app_id}.${domain}`;
      const repoUrl = `https://github.com/${org}/${app_id}`;
      const dataUrl = `https://data-${app_id}.${domain}`;

      let status: string;
      let isPrivate = false;
      try {
        // App hostnames are served by the route-mapped host worker — a plain
        // same-zone fetch would bypass it and report a false status.
        const check = await env.HOST.fetch(liveUrl, { method: "HEAD" });
        isPrivate = check.headers.get("X-PAS-Visibility") === "private";
        // A private app (#259) refuses an anonymous HEAD by design: the host marks
        // that refusal, so it reads as live-and-private, not down.
        status = check.ok
          ? "Live (200)"
          : check.headers.get("X-PAS-Visibility") === "private"
            ? `Live (private — sign-in required, ${check.status})`
            : `Down (${check.status})`;
      } catch {
        status = "Down (unreachable)";
      }

      // Route health does not imply storefront publication. Use the same
      // caller-scoped publication evidence as find_apps; never invent a link
      // when the directory is unavailable or the caller cannot see the app.
      let listing = isPrivate ? "none (private app)" : "unknown (publication not verified)";
      const token = requireToken();
      if (!isPrivate && token) {
        try {
          const query = new URLSearchParams({ q: liveUrl, limit: "1" });
          const directory = await pasApi(env.API, env.API_BASE, `/v1/apps/directory?${query}`, token) as {
            items?: Array<{ id: string; links?: { storePage?: string | null } }>;
          };
          const app = directory.items?.find((item) => item.id === app_id);
          if (app?.links && "storePage" in app.links) {
            listing = typeof app.links.storePage === "string" && /^https:\/\/proappstore\.online\/apps\/[a-z][a-z0-9-]*\/$/.test(app.links.storePage) ? app.links.storePage
              : app.links.storePage === null ? "none (not published to the storefront)" : listing;
          }
        } catch {
          // Preserve useful route diagnostics without claiming publication.
        }
      }

      return {
        content: [{
          type: "text" as const,
          text: [
            `**${app_id}**`,
            `Status: ${status}`,
            `Live: ${liveUrl}`,
            `Repo: ${repoUrl}`,
            `Listing: ${listing}`,
            `Data worker: ${dataUrl}`,
            `Deploy: push to main → auto-deploy via GitHub Actions`,
          ].join("\n"),
        }],
      };
    }
  );

  // ── platform_guide ─────────────────────────────────────────
  server.tool(
    "platform_guide",
    "Get the ProAppStore platform guide (skills.md) for AI-assisted development. Full reference for SDK, CLI, deployment, rules.",
    {},
    async () => {
      const res = await fetch("https://proappstore.online/skills.md");
      if (!res.ok) return errText("Failed to fetch skills.md");
      const text = await res.text();
      // The clause-numbered Application Standard is what an audit cites; skills.md
      // is the capability guide. Point every guide reader at both (#159).
      const standard = [
        "",
        "---",
        "## Recommended Application Standard (audit an app)",
        "- Guide + chapters: https://docs.proappstore.online/standard/",
        "- Audit procedure: https://docs.proappstore.online/standard/audit-instructions/",
        "- Clauses as data: https://docs.proappstore.online/standard/standard.json · finding contract: https://docs.proappstore.online/standard/finding.schema.json",
        "- Hosted apps set `initPro({ appId, authMode: 'platform-cookie' })` (PAS-AUTH-001).",
        "",
        "---",
        // #237: skills.md is served by the storefront repo and can lag the SDK; this
        // section is the current, authoritative way to build an app's UI.
        "This section is current and supersedes any older AppShell or navigation guidance above.",
        "",
        BUILD_WITH_APPSHELL,
      ].join("\n");
      return { content: [{ type: "text" as const, text: text + standard }] };
    }
  );

  // ── sdk_reference ──────────────────────────────────────────
  server.tool(
    "sdk_reference",
    "Quick reference for @proappstore/sdk. Start with feature 'shell': every app is wrapped in <AppShell app={app} nav={…}> (the app frame with built-in main navigation) — how to add navigation and a complete minimal app. 'components' lists every UI component (Button, Card, Input, Modal, Tabs, EmptyState, PageHeader, useToast, …). Also covers auth, db, storage, maps, AI, subscriptions, rooms and hooks.",
    {
      feature: z.enum([
        "all", "shell", "components", "auth", "kv", "counters", "rooms", "video", "proxy",
        "db", "storage", "maps", "ai", "notifications", "sms",
        "subscription", "tenant", "hooks", "ui", "recipes", "design_system"
      ]).optional().describe("Specific feature, or 'all' (the default, which starts with 'shell' and 'components'). Building an app? Read 'shell' first.")
    },
    async ({ feature }) => {
      const sections = buildSdkReferenceSections();

      const selected = feature === "all" || !feature
        ? Object.values(sections).join("\n\n")
        : sections[feature] ?? `Unknown feature: ${feature}`;

      return { content: [{ type: "text" as const, text: `# @proappstore/sdk Reference\n\n${selected}` }] };
    }
  );


  // ── recipe ──────────────────────────────────────────────────
  server.tool(
    "recipe",
    "Get a pre-built code recipe for common PAS app patterns (CRUD list, forms, modals, maps, AI chat, notifications, etc.). No name = list all recipes. With name = full copy-paste-ready code.",
    { name: z.string().optional().describe("Recipe name (e.g. 'crud-list', 'ai-chat'). Omit to list all.") },
    async ({ name }) => {
      return { content: [{ type: "text" as const, text: getRecipe(name) }] };
    }
  );
}
